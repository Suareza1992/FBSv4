import dotenv from 'dotenv';
// Keep the parsed values: dotenv does NOT override a variable already exported in
// the shell (e.g. an empty ANTHROPIC_API_KEY), so we fall back to .env where needed.
const dotenvParsed = dotenv.config().parsed || {};
import express from 'express';
import mongoose from 'mongoose';
import cors from 'cors';
import cookieParser from 'cookie-parser';           // H-2: HttpOnly JWT cookie
import helmet from 'helmet';                        // H-5: Security headers
import rateLimit from 'express-rate-limit';         // H-4: Brute-force protection
import compression from 'compression';               // gzip every response — see below
import path from 'path';
import fs from 'fs';
import http from 'http';                             // live sessions: raw server for the WS upgrade
import { execSync } from 'node:child_process';       // only to read the git SHA at boot when the host does not provide one
import { fileURLToPath } from 'url';
// nodemailer removed — email is sent via Resend HTTP API (SMTP blocked by Railway)
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { authenticateToken, authorizeRoles, setAccountGate, clearAccountGateCache } from './middleware/auth.js';
import { attachSignaling } from './signaling.js';   // live sessions: WebRTC signaling over WS
import Stripe from 'stripe';
import { v2 as cloudinary } from 'cloudinary';
import multer from 'multer';
import Anthropic from '@anthropic-ai/sdk';

// ==========================================================================
// --- CONFIGURATION ---
// ==========================================================================
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();

// ── How many proxies sit in front of this app ────────────────────────────────
// Express ignores X-Forwarded-For unless this is set, so req.ip was the PROXY's
// address — identical for every visitor on the planet. express-rate-limit keys on
// req.ip, so the login, invite and contact limiters were not per person at all:
// ten failed logins by anyone locked out every client for fifteen minutes.
//
// The number is the real hop count measured on the live server with
// GET /api/health/ip (TECHNICAL.md § 51), NOT Railway's generic advice of 1:
//
//   x-forwarded-for: 24.41.250.44, 79.127.217.66      ← client, then Railway's edge
//   socket:          ::ffff:100.64.0.3                 ← Railway's internal proxy
//
// Two hops: the edge (on Datacamp/CDN77 metal, which is where Railway's network
// runs) and the internal proxy. With 2, req.ip is the client. Setting it to 1
// would have bucketed everyone behind the edge together instead.
//
// Why a bigger number is NOT safer: a client can put anything in X-Forwarded-For.
// Trusting more hops than really exist means trusting the part of the header the
// CLIENT wrote, and the limiters could be bypassed by forging it. Trusting exactly
// the real hops ignores anything the client prepends — /api/health/ip proves this
// on every call, and says so if the count ever stops matching.
// ── Which build is actually running ─────────────────────────────────────────
// "Did my deploy land?" was being answered by inference — checking whether some
// file existed, or whether a field had appeared in a response. This answers it
// outright, and it is read ONCE at boot rather than per request.
//
// Railway sets RAILWAY_GIT_* on every deploy. Running locally there is no such
// variable, so it falls back to asking git directly; a deployed build without
// either simply reports null instead of guessing.
const BUILD = (() => {
    const env = process.env;
    let commit  = env.RAILWAY_GIT_COMMIT_SHA || env.GIT_COMMIT_SHA || env.SOURCE_VERSION || null;
    let branch  = env.RAILWAY_GIT_BRANCH || null;
    let message = env.RAILWAY_GIT_COMMIT_MESSAGE || null;
    if (!commit) {
        // execSync rather than reading .git/refs by hand: refs get packed away by
        // `git gc`, and git knows where they went.
        try {
            const run = (c) => execSync(c, { cwd: __dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
            commit  = run('git rev-parse HEAD');
            branch  = branch  || run('git rev-parse --abbrev-ref HEAD');
            message = message || run('git log -1 --pretty=%s');
        } catch { /* no git, no .git directory — leave them null */ }
    }
    return {
        commit:   commit ? String(commit).slice(0, 7) : null,
        branch:   branch || null,
        message:  message ? String(message).split('\n')[0].slice(0, 120) : null,
        // When THIS process started, which on Railway is when the deploy went live.
        startedAt: new Date().toISOString(),
    };
})();

// "hace 3 días" — the part that actually answers the question at a glance.
const sinceBoot = () => {
    const ms = Date.now() - new Date(BUILD.startedAt).getTime();
    const mins = Math.floor(ms / 60000);
    if (mins < 1)  return 'hace unos segundos';
    if (mins < 60) return `hace ${mins} minuto${mins === 1 ? '' : 's'}`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24)  return `hace ${hrs} hora${hrs === 1 ? '' : 's'}`;
    const days = Math.floor(hrs / 24);
    return `hace ${days} día${days === 1 ? '' : 's'}`;
};

const TRUST_PROXY_HOPS = Number(process.env.TRUST_PROXY_HOPS ?? 2);
app.set('trust proxy', TRUST_PROXY_HOPS);
const JWT_SECRET = process.env.JWT_SECRET || 'CHANGE_ME_IN_PRODUCTION'; // NEW: JWT secret from env
// SECURITY: a missing/default JWT secret means anyone can forge admin tokens.
// Refuse to boot in production; warn loudly elsewhere so it gets fixed.
if (!process.env.JWT_SECRET || JWT_SECRET === 'CHANGE_ME_IN_PRODUCTION' || JWT_SECRET.length < 32) {
    const msg = 'FATAL: JWT_SECRET is unset, default, or too short (<32 chars). Set a long random JWT_SECRET in the environment.';
    if (process.env.NODE_ENV === 'production') { console.error(msg); throw new Error(msg); }
    console.warn('WARNING: ' + msg + ' (allowed only in non-production)');
}
const APP_URL = process.env.APP_URL || 'http://localhost:3000';         // NEW: app URL from env
const DEBUG = process.env.DEBUG === 'true'; // Set DEBUG=true in .env for local dev verbose logging

// --- STRIPE ---
const stripe = process.env.STRIPE_SECRET_KEY
    ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-06-20' })
    : null;
const stripeReady = (res) => {
    if (!stripe) { res.status(503).json({ message: 'Stripe no está configurado. Agrega STRIPE_SECRET_KEY en .env.' }); return false; }
    return true;
};

// --- CLOUDINARY ---
cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key:    process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
});

// --- ANTHROPIC (meal recommender) ---
// process.env wins, but fall back to the parsed .env value — dotenv won't override
// an ANTHROPIC_API_KEY that's already exported (often empty) in the shell. Null when
// truly unset so the route can 503 gracefully.
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY || dotenvParsed.ANTHROPIC_API_KEY || '';
const anthropic = ANTHROPIC_KEY ? new Anthropic({ apiKey: ANTHROPIC_KEY }) : null;

// Meal recommender controls (override via env):
//  - ENABLED: set 'false' to keep the feature dark in production until launch.
//  - DAILY:   max suggestions per client per day (fairness + abuse guard).
//  - MONTHLY: hard global cap per month. At Haiku rates (~$0.005/call) 3000 ≈ $15,
//    a safety margin under a $20 budget. The Anthropic Console spend limit is the
//    ultimate backstop — this just makes us hit it gracefully (or never).
const MEAL_SUGGESTION_ENABLED = process.env.MEAL_SUGGESTION_ENABLED !== 'false';
const intEnv = (v, d) => { const n = parseInt(v, 10); return Number.isNaN(n) ? d : n; };  // keeps a real 0
const MEAL_DAILY_LIMIT   = intEnv(process.env.MEAL_DAILY_LIMIT,   5);
const MEAL_MONTHLY_LIMIT = intEnv(process.env.MEAL_MONTHLY_LIMIT, 3000);   // shared global $ cap (recommender + parser)
// Natural-language food logging ("Describir" tab). Separate flag so it can launch
// independently; its own per-client daily cap; shares the global monthly $ cap above.
const FOOD_NLP_ENABLED     = process.env.FOOD_NLP_ENABLED !== 'false';
const FOOD_NLP_DAILY_LIMIT = intEnv(process.env.FOOD_NLP_DAILY_LIMIT, 20);
// Trainer's on-demand "Revisar equipo" workout check. Own flag + per-trainer daily
// cap; shares the global monthly $ cap above.
const EQUIPMENT_CHECK_ENABLED     = process.env.EQUIPMENT_CHECK_ENABLED !== 'false';
const EQUIPMENT_CHECK_DAILY_LIMIT = intEnv(process.env.EQUIPMENT_CHECK_DAILY_LIMIT, 50);
// Nutrition-label photo scanner ("Escanear > Etiqueta"). Client photographs a
// Nutrition Facts panel; Claude vision extracts serving + macros for confirm/edit.
// Own flag + per-client daily cap; shares the global monthly $ cap above.
const FOOD_SCAN_ENABLED     = process.env.FOOD_SCAN_ENABLED !== 'false';
const FOOD_SCAN_DAILY_LIMIT = intEnv(process.env.FOOD_SCAN_DAILY_LIMIT, 10);

// ── Live sessions (video calls) ──────────────────────────────────────────────
// OFF unless explicitly set to the string 'true'. Every other flag in this block
// defaults ON (`!== 'false'`) because those features are cheap and finished; this
// one is the reverse on purpose. It depends on a paid TURN relay that is not set
// up yet, it has never carried a real call, and the native app has no call UI at
// all — so "unset" must mean "nobody can place a call", not "everybody can".
//
// To turn it back on: set LIVE_SESSIONS_ENABLED=true in Railway and redeploy.
// Nothing is deleted while it is off — call history, the code and the schema all
// stay exactly as they are.
const LIVE_SESSIONS_ENABLED = process.env.LIVE_SESSIONS_ENABLED === 'true';

// Multer: store file in memory so we can stream the buffer straight to Cloudinary
const photoUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB max
    fileFilter: (req, file, cb) => {
        if (!file.mimetype.startsWith('image/')) return cb(new Error('Solo se permiten imágenes.'));
        cb(null, true);
    }
});

// Blog covers are downscaled to 1200x675 on the way in, so the source can be as
// large as a stock photo or a phone's full-resolution shot without hurting
// anything. The 10 MB profile-photo cap was rejecting those before they ever
// reached Cloudinary.
const coverUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB
    fileFilter: (req, file, cb) => {
        if (!file.mimetype.startsWith('image/')) return cb(new Error('Solo se permiten imágenes.'));
        cb(null, true);
    }
});

// Helper: upload a buffer to Cloudinary and return the result
const uploadToCloudinary = (buffer, options) => new Promise((resolve, reject) => {
    cloudinary.uploader.upload_stream(options, (error, result) => {
        if (error) reject(error);
        else resolve(result);
    }).end(buffer);
});

// Build a public CDN URL for a progress photo (upload type — no signing needed).
// Security: the URL contains a random Cloudinary public_id (non-guessable) and
// the API endpoints that return this URL require auth, so privacy is preserved.
const getPhotoUrl = (publicId) => cloudinary.url(publicId, {
    type:   'upload',
    secure: true,
});

// ── Compression ──────────────────────────────────────────────────────────────
// Mounted FIRST so it wraps every response below it — static files and JSON alike.
// The shell alone was 1.3 MB of uncompressed text; gzip takes it to ~285 KB (78%
// off), and the JSON responses compress just as well, which is what the mobile
// app feels on cellular.
//
// `filter` keeps the library's own default (skips images, video and anything
// already compressed — re-zipping a JPEG only burns CPU) and adds one rule of
// ours: a response may opt out with `Cache-Control: no-transform`.
//
// Why this sits ABOVE the Stripe raw-body exclusion: compression only ever
// touches the RESPONSE. The webhook's signature is computed over the REQUEST
// body, so the two never interact.
app.use(compression({
    filter: (req, res) => res.getHeader('Cache-Control')?.toString().includes('no-transform')
        ? false
        : compression.filter(req, res),
}));

// Stripe webhook needs raw body for signature verification — exclude it from json parsing
app.use((req, res, next) => {
    if (req.path === '/api/stripe/webhook') return next();
    express.json({ limit: '2mb' })(req, res, next);
});
app.use(cookieParser()); // H-2: parse cookies so auth middleware can read the JWT cookie

// H-5: Security headers via Helmet
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc:     ["'self'", "'unsafe-inline'", "https://cdn.tailwindcss.com", "https://cdn.jsdelivr.net", "https://cdnjs.cloudflare.com"],
            scriptSrcAttr: ["'unsafe-inline'"], // allow onclick="..." attributes (SPA uses event delegation + inline handlers)
            styleSrc:   ["'self'", "'unsafe-inline'", "https://cdnjs.cloudflare.com", "https://fonts.googleapis.com"],
            imgSrc:     ["'self'", "data:", "blob:", "https://res.cloudinary.com",
                         "https://images.unsplash.com", "https://i.pravatar.cc",
                         "https://img.youtube.com", "https://i.ytimg.com", "https://*.ytimg.com"], // YouTube thumbnails + Cloudinary profile/progress photos
            fontSrc:    ["'self'", "https://fonts.gstatic.com", "https://cdnjs.cloudflare.com"],
            // openfoodfacts domains: the browser calls OFF directly for barcode
            // lookups (world.) and the "Buscar en internet" food search (search.)
            // — client's own connection: free, keyless, and no server quota.
            // 'self' does NOT reliably cover ws:/wss: across browsers, so the
            // signaling socket's scheme is listed explicitly. Omit these and the
            // socket is blocked by CSP with a console violation and NO server-side
            // error — a silent failure that is very hard to trace.
            connectSrc: ["'self'", "https://api.nal.usda.gov", "https://cdn.jsdelivr.net", "https://world.openfoodfacts.org", "https://search.openfoodfacts.org",
                         "ws://localhost:3000", "wss://api.fitbysuarez.com", "wss://fitbysuarez.com"],
            // Live-session <video> uses srcObject (a MediaStream), which CSP does
            // not gate — but blob: costs nothing and covers any future
            // URL.createObjectURL use (recording, snapshots).
            mediaSrc:   ["'self'", "blob:"],
            frameSrc:   ["'self'", "https://www.youtube.com", "https://youtube.com",
                         "https://www.youtube-nocookie.com", "https://player.vimeo.com", "https://drive.google.com"],
        }
    },
    crossOriginEmbedderPolicy: false, // needed for embedded iframes
    // Allow our origin to be sent as Referer when loading YouTube iframes.
    // Helmet's default is "no-referrer" which strips the Referer header, causing
    // YouTube's player to fail with Error 153 (can't verify the embedding domain).
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
}));

// FIX: Configure CORS with allowed origins instead of allowing everything
app.use(cors({
    origin: process.env.CORS_ORIGIN || APP_URL,
    credentials: true
}));

// H-4: Rate limiters for sensitive auth endpoints
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Demasiados intentos. Intenta nuevamente en 15 minutos.' }
});
const inviteLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, // 1 hour
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Demasiadas solicitudes. Intenta nuevamente más tarde.' }
});

// H-2: Helper — sets the JWT as an HttpOnly cookie (JS cannot read it)
const IS_HTTPS = APP_URL.startsWith('https');
const setAuthCookie = (res, token) => {
    res.cookie('auth_token', token, {
        httpOnly: true,
        secure: IS_HTTPS,
        sameSite: IS_HTTPS ? 'strict' : 'lax',
        maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
    });
};

// ── SPA partials must never be opened as pages ───────────────────────────────
// The section files (clientes_content.html, client_nutricion.html, …) are HTML
// FRAGMENTS — a bare <div> with no <head>, stylesheet or script. express.static
// happily serves them, and it runs long before the SPA catch-all, so
// right-click → "open in new tab" on a nav link gave the user raw unstyled markup.
//
// The nav links now use hash routes, but old bookmarks and shared links still
// exist, so redirect a NAVIGATION to the app. The SPA's own fetch() for the same
// file must still get the fragment — `Sec-Fetch-Mode: navigate` is what separates
// "the user typed/clicked this into the address bar" from "script asked for it".
const SPA_PARTIALS = new Set([
    'trainer_home', 'notifications_content', 'clientes_content', 'entrenadores_content',
    'programas_content', 'nutricion_content', 'pagos_content', 'blog_content', 'ajustes_content',
    'library_content',
    'client_inicio', 'client_programas', 'client_metricas', 'client_nutricion',
    'client_equipo', 'client_progress', 'client_clock', 'client_historial',
    'trainer-dashboard', 'client-dashboard',
]);
// Partials the SPA router has no module for: redirect them to the shell, not to
// a dead hash. Kept as its own set so the pairing is visible — every other slug
// above must resolve in stateFromHash().
const NO_MODULE = new Set(['trainer-dashboard', 'client-dashboard', 'library_content']);
app.use((req, res, next) => {
    if (req.method !== 'GET' || !req.path.endsWith('.html')) return next();
    const slug = req.path.replace(/^\//, '').replace(/\.html$/, '');
    if (!SPA_PARTIALS.has(slug)) return next();          // signup.html, privacidad.html… are real pages

    const navigating = req.get('Sec-Fetch-Mode') === 'navigate'
                    || req.get('Sec-Fetch-Dest') === 'document';
    if (!navigating) return next();                      // the SPA's own fetch — hand over the fragment

    // Some of these have no module behind them — the dashboards are the shell
    // itself, and library_content.html is an orphan whose contents were folded
    // into programas_content. Sending those to a hash the router cannot resolve
    // would leave the user staring at a blank frame, so they go to the app root.
    const hash = NO_MODULE.has(slug) ? '' : `#/${slug.replace(/_content$/, '')}`;
    return res.redirect(302, `/${hash}`);
});

app.use(express.static('public'));

// --- DEBUGGING (only printed when DEBUG=true in .env) ---
if (DEBUG) {
    console.log("Resend key loaded:", process.env.RESEND_API_KEY ? "YES" : "NO");
    console.log("Trainer email (GMAIL_USER):", process.env.GMAIL_USER || "Not Set");
}

// --- MONGODB CONNECTION ---
// ── autoIndex ────────────────────────────────────────────────────────────────
// Mongoose's default is ON: on every boot it walks each schema and issues
// createIndex for anything declared. In development that is convenient. In
// production it is two problems:
//
//   1. It runs index builds on a live database during startup, against whatever
//      the code says — which is how the broken `sparse` payment indexes reached
//      production before anyone had reviewed them (see TECHNICAL.md § 26).
//   2. It costs time and I/O on every deploy, for work that is almost always a
//      no-op.
//
// Off in production: index changes become a deliberate, reviewed migration.
// Declare the index in the schema, then create it by hand, then deploy.
const IS_PROD = process.env.NODE_ENV === 'production';
// SYNC_INDEXES = 'true' (apply) | 'dry' (preview only). Anything else is a normal boot.
const SYNC_MODE = ['true', 'dry'].includes(process.env.SYNC_INDEXES) ? process.env.SYNC_INDEXES : null;
// A preview must change NOTHING, and outside production autoIndex would quietly create
// indexes the moment the models load — so it is forced off for either maintenance run.
mongoose.set('autoIndex', !IS_PROD && !SYNC_MODE);

mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/fitbysuarez')
.then(async () => {
    console.log('MongoDB Conectado');
    // With autoIndex off, index changes are applied deliberately, in two steps:
    //     SYNC_INDEXES=dry  npm start     → PREVIEW: lists what would be created / dropped, changes nothing
    //     SYNC_INDEXES=true npm start     → APPLY: creates what the schemas declare and DROPS indexes
    //                                       the schemas no longer declare
    // Run the preview first and read the "would DROP" list before applying it on prod.
    if (SYNC_MODE === 'dry') {
        console.log('SYNC_INDEXES=dry — PREVIEW ONLY. Nothing will be created or dropped.\n');
        let toCreate = 0, toDrop = 0, failed = 0;
        for (const [name, Model] of Object.entries(mongoose.models)) {
            try {
                const diff = await Model.diffIndexes();
                const create = diff.toCreate || [], drop = diff.toDrop || [];
                toCreate += create.length; toDrop += drop.length;
                if (!create.length && !drop.length) continue;
                console.log(`${name}  (collection: ${Model.collection.name})`);
                // diffIndexes only reports the key; the schema holds the options (name, TTL,
                // unique, partial filter) — and the options are what a reader needs to see.
                const declared = Model.schema.indexes();
                for (const ix of create) {
                    const opts = declared.find(([spec]) => JSON.stringify(spec) === JSON.stringify(ix))?.[1];
                    console.log(`  would CREATE  ${JSON.stringify(ix)}${opts ? `  ${JSON.stringify(opts)}` : ''}`);
                }
                for (const ix of drop)   console.log(`  would DROP    ${ix}`);
            } catch (e) {
                failed++;
                console.log(`${name}: could not compare (${e.message})`);
            }
        }
        console.log(`\nPreview complete: ${toCreate} to create, ${toDrop} to drop${failed ? `, ${failed} model(s) could not be checked` : ''}.`);
        console.log(toDrop ? 'Read the DROP lines above before running SYNC_INDEXES=true.' : 'Nothing would be dropped.');
        console.log('Nothing was changed. Exiting.');
        process.exit(0);
    }
    // syncIndexes() creates what the schemas declare and DROPS indexes the schemas
    // no longer declare — which is why SYNC_INDEXES=dry exists.
    if (SYNC_MODE === 'true') {
        console.log('SYNC_INDEXES=true — syncing schema indexes…');
        const result = await mongoose.syncIndexes();
        for (const [model, dropped] of Object.entries(result)) {
            if (dropped?.length) console.log(`  ${model}: dropped ${dropped.join(', ')}`);
        }
        console.log('Index sync complete. Exiting.');
        process.exit(0);
    }
    await seedAdmin();
})
.catch(err => console.error('Error de MongoDB:', err));

// --- SEED ADMIN/TRAINER ACCOUNT ---
async function seedAdmin() {
    const adminEmail = 'fitbysuarez@gmail.com';
    try {
        const exists = await mongoose.connection.collection('users').findOne({ email: adminEmail });
        if (!exists) {
            // FIX: Use env variable instead of hardcoded password
            const adminPassword = process.env.ADMIN_SEED_PASSWORD;
            if (!adminPassword) {
                console.error('ADMIN_SEED_PASSWORD not set in .env — skipping admin seed.');
                return;
            }
            const hashedPassword = await bcrypt.hash(adminPassword, 10);
            await mongoose.connection.collection('users').insertOne({
                name: 'Coach Suarez',
                lastName: '',
                email: adminEmail,
                password: hashedPassword,
                role: 'trainer',
                program: 'Sin Asignar',
                group: 'General',
                type: 'Remoto',
                dueDate: '',
                isActive: true,
                isFirstLogin: false,
                isDeleted: false,
                location: '',
                timezone: 'America/Puerto_Rico',
                unitSystem: 'imperial',
                height: { feet: 0, inches: 0 },
                weight: 0,
                birthday: '',
                gender: '',
                phone: '',
                emailPreferences: { dailyRoutine: true, incompleteRoutine: false },
                createdAt: new Date()
            });
            console.log('Admin/Trainer account seeded: fitbysuarez@gmail.com');
        } else {
            console.log('Admin/Trainer account already exists — skipping seed.');
        }
    } catch (err) {
        console.error('Error seeding admin:', err);
    }

    // Seed default group
    try {
        const groupsCol = mongoose.connection.collection('groups');
        const exists = await groupsCol.findOne({ name: 'General' });
        if (!exists) {
            await groupsCol.insertOne({ name: 'General', createdAt: new Date() });
            console.log('Default group "General" seeded.');
        }
    } catch (err) {
        console.error('Error seeding default group:', err);
    }
}

// =============================================================================
// 1. DATABASE SCHEMAS
// =============================================================================
const UserSchema = new mongoose.Schema({
    name: { type: String, required: true },
    lastName: { type: String, default: "" },
    email: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    role: { type: String, default: 'client' }, // 'client' | 'trainer'
    // Superadmin is an ADDITIVE capability, not a replacement role. The account keeps
    // role:'trainer' (so every existing trainer check keeps working and it can carry its
    // own clients) and this flag grants oversight on top: manage trainers, see all clients.
    isSuperadmin: { type: Boolean, default: false },
    trainerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }, // trainer who manages this client
    program: { type: String, default: "Sin Asignar" },
    // Live link to the assigned program so edits to it can re-sync this client's
    // calendar. Set when a program is pushed to the calendar; cleared on unassign.
    assignedProgram: {
        programId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Program', default: null },
        startDate:    { type: String, default: null },  // YYYY-MM-DD that grid day `anchorOffset` mapped to
        anchorOffset: { type: Number, default: 0 },     // global grid index anchored to startDate
    },
    // The client's SECOND program, when one was assigned to the alternative slot
    // (the gym programme and the at-home one). Auto-sync visits a client once per
    // link, so without this a trainer's edits to the second program never reached
    // anybody — the client was only ever linked to their first.
    assignedProgramAlt: {
        programId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Program', default: null },
        startDate:    { type: String, default: null },
        anchorOffset: { type: Number, default: 0 },
    },
    group: { type: String, default: "General" },
    type: { type: String, default: "Remoto" },
    dueDate: { type: String, default: "" },
    isActive: { type: Boolean, default: true },
    isFirstLogin: { type: Boolean, default: true },
    isDeleted: { type: Boolean, default: false },
    // Daily "active day" streak (Duolingo-style) — updated by POST /api/me/active.
    lastActiveDate: { type: String, default: null },   // YYYY-MM-DD of last app open
    activityStreak: { type: Number, default: 0 },      // consecutive active days
    longestStreak:  { type: Number, default: 0 },      // best run ever
    location: { type: String, default: "" },
    timezone: { type: String, default: "America/Puerto_Rico" },
    unitSystem: { type: String, default: "imperial" },
    servingUnit: { type: String, default: "g" }, // 'g' or 'oz' — client's preferred food serving unit
    // UNUSED. There was an "Ocultar del dashboard — no mostrar resultados ni
    // notificaciones" switch in the client modal that saved this and nothing else: no
    // query filtered on it and no notification consulted it, so flipping it did nothing.
    // The control was removed rather than implemented — muting a client would mean
    // auditing every dashboard count and the notification funnel, and in the app's whole
    // life not one of the 23 accounts had ever been switched on. The FIELD stays so the
    // existing documents need no migration; it is written by nothing.
    hideFromDashboard: { type: Boolean, default: false },
    height: { feet: { type: Number, default: 0 }, inches: { type: Number, default: 0 } },
    weight: { type: Number, default: 0 },
    birthday: { type: String, default: "" },
    gender: { type: String, default: "" },
    // ── Onboarding (collected once, on first run of the mobile app) ──────────
    nickname: { type: String, default: "" },
    goals: { type: [String], default: [] },          // e.g. ['lose_weight','build_muscle']
    activityLevel: { type: String, default: "" },     // 'beginner' | 'intermediate' | 'advanced'
    onboardedAt: { type: Date, default: null },       // set once the wizard completes

    restingHr: { type: Number, default: null },
    thr: { type: Number, default: null },
    mahr: { type: Number, default: null },
    phone: { type: String, default: "" },
    emailPreferences: { dailyRoutine: { type: Boolean, default: true }, incompleteRoutine: { type: Boolean, default: false } },
    profilePicture: { type: String, default: "" },
    equipment: { type: mongoose.Schema.Types.Mixed, default: {} },
    // Per-client toggle for the trainer's AI "Revisar equipo" workout check.
    // When false, the check is skipped entirely (no flags) — e.g. for full-gym clients.
    equipmentCheckOn: { type: Boolean, default: true },
    injuredMuscles: { type: mongoose.Schema.Types.Mixed, default: {} },
    dietaryPreferences: {
        dietType:  { type: String,   default: '' },  // '' | omnivoro | vegetariano | vegano | pescetariano | keto | paleo | otro
        allergies: { type: [String], default: [] },  // e.g. ['Mariscos','Maní'] — never recommend these
        dislikes:  { type: [String], default: [] },  // foods to avoid recommending (preference, not safety)
        notes:     { type: String,   default: '' },  // free-text catch-all for the meal recommender
    },
    macroSettings: {
        goal:         { type: String, default: 'maintain' }, // maintain | cut250 | cut500 | bulk250 | bulk500
        proteinRatio: { type: Number, default: 0.4 },
        fatRatio:     { type: Number, default: 0.3 },
        carbRatio:    { type: Number, default: 0.3 },
        targetCal:    { type: Number, default: 0 },
        goalProtein:  { type: Number, default: 0 },
        goalCarbs:    { type: Number, default: 0 },
        goalFat:      { type: Number, default: 0 },
    },
    // Saved interval ("do or die") workout presets. Stored on the USER rather than
    // in device storage so a client's setups follow them between the web app and
    // the phone, and survive a reinstall — the point of a preset is not having to
    // rebuild the workout every session.
    //
    // `_id: false` because these are value objects, not documents: the client
    // replaces the whole array on save and never references one by id.
    intervalPresets: {
        type: [{
            _id:           false,
            name:          { type: String, default: '' },
            totalSec:      { type: Number, default: 1800 },  // overall cap; 0 = no limit
            activeSec:     { type: Number, default: 30 },    // work
            activeRestSec: { type: Number, default: 15 },    // between exercises
            fullRestSec:   { type: Number, default: 60 },    // between rounds
            exercises:     { type: Number, default: 4 },     // work bouts per round
        }],
        default: [],
    },
    waterGoal: { type: Number, default: 64 }, // oz per day
    paymentHandles: {
        // Personal / current ATH Móvil — the name or handle a client searches for.
        athMovil: { type: String, default: '' },
        // The COMMERCIAL (ATH Móvil Business) account, for when one exists. Kept
        // separate rather than overwriting the personal handle so both can be held
        // during the switch-over. When set, this is what clients are shown.
        athMovilBusiness: { type: String, default: '' },
        // Optional: the phone number registered to the ATH Móvil account. Some
        // clients find a number easier to use than a business name.
        athMovilPhone: { type: String, default: '' },
        venmo:    { type: String, default: '' }, // Venmo @handle (without @)
        paypal:   { type: String, default: '' }, // PayPal.me username (without paypal.me/)
    },
    createdAt: { type: Date, default: Date.now },
    resetPasswordToken: String,
    resetPasswordExpires: Date,
    inviteToken: String,
    inviteExpires: Date,
    stripeCustomerId: { type: String, default: null },  // Stripe customer ID for this client
});
const User = mongoose.model('User', UserSchema);

// Resolve the acting user's full record once per request (JWT only carries
// { id, email, role } — isSuperadmin lives in the DB).
const getActor = async (req) => {
    if (!req._actor) req._actor = await User.findById(req.user.id).select('role isSuperadmin');
    return req._actor;
};

// Superadmin = trainer powers PLUS oversight. Checked from the DB flag, never
// from the role string, so the account keeps role:'trainer' and nothing that
// gates on 'trainer' can ever lock it out.
const isSuperadmin = async (req) => !!(await getActor(req))?.isSuperadmin;

const requireSuperadmin = async (req, res, next) => {
    if (await isSuperadmin(req)) return next();
    res.status(403).json({ message: 'Solo el superadmin puede hacer esto.' });
};

const assertOwnership = (req, res, clientId) => {
    if (req.user.role === 'client' && String(req.user.id) !== String(clientId)) {
        res.status(403).json({ message: 'Forbidden' });
        return false;
    }
    return true;
};

// May the acting user touch this client's data?
//   superadmin -> always
//   client     -> only their own record
//   trainer    -> their own record, clients assigned to them, and legacy clients
//                 with no trainerId recorded. A MISSING owner must never produce a
//                 403: every client predating the trainerId field has none, and
//                 treating that as "not yours" locks trainers out of their own roster.
const canTouchClient = async (req, clientId) => {
    if (req.user.role === 'client') return String(req.user.id) === String(clientId);
    if (await isSuperadmin(req)) return true;
    if (String(req.user.id) === String(clientId)) return true;
    const client = await User.findById(clientId).select('trainerId');
    if (!client) return false;
    if (client.trainerId == null) return true;          // legacy / unassigned
    return String(client.trainerId) === String(req.user.id);
};

// ── Live sessions: may this user place a call to that one? ───────────────────
// Deliberately NOT canTouchClient(). That answers "may you read/write this client's
// DATA", which is one-directional: a client can never touch their trainer's record,
// so reusing it would make calling your own trainer back impossible. Calling is a
// different relationship and deserves its own rule.
//
// Returns the names and trainer-of-record too, because the caller needs all three
// and this is already the one place that loads both users.
const resolveCallTarget = async (actor, targetId) => {
    if (!mongoose.isValidObjectId(targetId)) return { ok: false, code: 'BAD_TARGET' };
    if (String(actor.id) === String(targetId)) return { ok: false, code: 'SELF_CALL' };

    const fields = 'name lastName role trainerId isSuperadmin isActive isDeleted';
    const [me, them] = await Promise.all([
        User.findById(actor.id).select(fields).lean(),
        User.findById(targetId).select(fields).lean(),
    ]);
    if (!me || !them) return { ok: false, code: 'NO_USER' };
    if (them.isDeleted || them.isActive === false) return { ok: false, code: 'TARGET_INACTIVE' };

    const fullName = (u) => [u.name, u.lastName].filter(Boolean).join(' ').trim();

    let allowed = false;
    let trainerId = null;

    if (me.isSuperadmin) {
        allowed = true;
        trainerId = them.role === 'client' ? (them.trainerId || me._id) : me._id;
    } else if (me.role === 'client') {
        // A client may call their OWN trainer and nobody else.
        allowed = !!me.trainerId && String(me.trainerId) === String(targetId);
        trainerId = me.trainerId;
    } else {
        // Trainer -> a client on their roster. A NULL trainerId means a legacy account
        // that predates the field; treating that as "not mine" would lock trainers out
        // of their own roster, exactly as noted on canTouchClient above.
        allowed = them.role === 'client'
            && (them.trainerId == null || String(them.trainerId) === String(me._id));
        trainerId = me._id;
    }

    if (!allowed) return { ok: false, code: 'NOT_ALLOWED' };
    if (!trainerId) return { ok: false, code: 'NO_TRAINER' };

    return {
        ok: true,
        trainerId,
        callerName: fullName(me),
        calleeName: fullName(them),
        calleeIsClient: them.role === 'client',
        callerIsClient: me.role === 'client',
    };
};

const ExerciseSchema = new mongoose.Schema({
    name: { type: String, required: true, unique: true },
    // Trainer who created this exercise. The library is SHARED for reading — any
    // trainer may use any exercise — but only the creator (or the superadmin) may
    // edit or delete it. Null means "unowned" (predates this field): superadmin-only.
    trainerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    videoUrl: { type: String, default: "" },
    category: { type: [String], default: ["General"] },
    instructions: { type: String, default: "" },
    muscleGroupId: { type: String, default: "" },
    origin: { type: String, default: "" },
    insertion: { type: String, default: "" },
    pushPull: { type: String, enum: ['push', 'pull', 'both', ''], default: "" },

    // ── Routine-generator metadata ───────────────────────────────────────────
    // Filled by scripts/enrich-exercises.mjs, which derives all of it from the
    // exercise NAME. Everything here is optional: an untagged exercise is simply
    // never auto-selected by the generator, it stays fully usable by hand.

    // Movement pattern. Split templates are built from PATTERNS, not muscles —
    // "every session needs a hinge and a horizontal push" is how programming
    // actually works, and it's what keeps a generated week balanced.
    pattern: {
        type: String,
        enum: ['squat', 'hinge', 'lunge', 'push_h', 'push_v', 'pull_h', 'pull_v',
               'carry', 'core', 'rotation', 'isolation', 'mobility', 'cardio', ''],
        default: ''
    },
    // Compounds lead a session and get lower reps / longer rest; isolation closes
    // it out. Drives both ordering and the set/rep prescription.
    role: { type: String, enum: ['compound', 'accessory', 'isolation', ''], default: '' },
    // Tokens chosen to match the CLIENT equipment object exactly (dumbbells,
    // plates, kettlebells, cables, stations.{barra,banco,prensa,squat},
    // other.{bands,trx,mat,pullup,treadmill,bike,row,box}) so the generator can
    // filter by what someone owns with no translation layer in between.
    equipment: { type: [String], default: [] },
    // Per-side work: affects set counts and session time.
    unilateral: { type: Boolean, default: false },
    // Muscles worked beyond muscleGroupId — used for weekly volume accounting.
    secondaryMuscles: { type: [String], default: [] },

    lastUpdated: { type: Date, default: Date.now }
});
const Exercise = mongoose.model('Exercise', ExerciseSchema);

const WorkoutLogSchema = new mongoose.Schema({
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    date: { type: String, required: true },
    programName: String,
    exercises: [{ name: String, completed: { type: Boolean, default: false }, notes: String }],
    isComplete: { type: Boolean, default: false }
});
const WorkoutLog = mongoose.model('WorkoutLog', WorkoutLogSchema);

// One exercise slot. Shared by a day's main block and its alternative block, so
// the two can never drift apart — see `alternative` in the schema below.
const WorkoutExerciseFields = {
    id:           Number,
    name:         { type: String, default: '' },
    instructions: { type: String, default: '' },  // trainer's prescribed sets/reps/etc.
    results:      { type: String, default: '' },  // client's logged results
    videoUrl:     { type: String, default: '' },
    isSuperset:   { type: Boolean, default: false },
    supersetHead: { type: Boolean, default: false },
    isComplete:   { type: Boolean, default: false }, // per-exercise completion by client
    // Per-exercise effort rating logged by the client alongside their results.
    // Independent of the day-level `rpe` (which rates the whole session).
    rpe:          { type: Number, min: 1, max: 10, default: null },
    // Set when the CLIENT swapped this slot for a same-muscle alternative, so
    // the trainer can see what was originally prescribed. Empty = untouched.
    swappedFrom:  { type: String, default: '' },
};

const ClientWorkoutSchema = new mongoose.Schema({
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    date:     { type: String, required: true },
    title:    { type: String, default: 'Workout' },
    isRest:   { type: Boolean, default: false },
    restType: { type: String, default: '' },          // 'rest' | 'active_rest'

    // ── Program provenance (for auto-sync when the program is edited) ────────────
    // Set when this day was created by pushing a program. null sourceProgramId =
    // a manually-added/standalone day, which auto-sync must NEVER touch.
    sourceProgramId: { type: mongoose.Schema.Types.ObjectId, ref: 'Program', default: null },
    sourceWeek:      { type: Number, default: null },  // 0-based week index in the program grid
    sourceDayNum:    { type: Number, default: null },  // 1..7 day-of-week slot in the program grid
    // True once a trainer hand-edits this client's day after assignment, so a
    // later program re-sync preserves the custom version instead of overwriting.
    manualEdit:      { type: Boolean, default: false },

    // ── Warmup ─────────────────────────────────────────────────────────────────
    warmup:        { type: String, default: '' },     // general instructions text
    warmupVideoUrl:{ type: String, default: '' },     // section-level video (legacy)
    warmupItems: [{                                   // individual warmup exercises
        id:       Number,
        name:     { type: String, default: '' },
        videoUrl: { type: String, default: '' },
    }],

    // ── Exercises ──────────────────────────────────────────────────────────────
    // Shape defined once above and used for BOTH blocks. The alternative is a
    // real workout, not a note — it logs results exactly like the main one, so
    // sharing the shape is the only way to guarantee the two never drift apart.
    exercises: [WorkoutExerciseFields],

    // ── Alternative block ──────────────────────────────────────────────────────
    // A second, complete routine for the SAME day: the gym session, and the
    // can't-get-to-the-gym version. One ClientWorkout still owns the day, so
    // `{clientId, date}` stays unique and program sync, the calendar and both
    // "Hoy" screens keep working untouched — the day simply carries a second
    // exercise list the client can switch to.
    //
    // Empty `exercises` = no alternative offered, which is every day that
    // already exists.
    alternative: {
        label:     { type: String, default: '' },      // e.g. "En casa", or a program's name
        exercises: [WorkoutExerciseFields],
        // Provenance, mirroring the main block's. Set when this slot was filled by
        // assigning a whole PROGRAM to the alternative, which is how a client ends
        // up with a gym program and an at-home program over the same dates.
        sourceProgramId: { type: mongoose.Schema.Types.ObjectId, ref: 'Program', default: null },
        sourceWeek:      { type: Number, default: null },
        sourceDayNum:    { type: Number, default: null },
        manualEdit:      { type: Boolean, default: false },
    },
    // Which block the client actually did. The CLIENT owns this field; the
    // trainer reads it to see whether the session happened as prescribed.
    chosenBlock: { type: String, enum: ['main', 'alternative'], default: 'main' },

    // ── Cooldown ───────────────────────────────────────────────────────────────
    cooldown:        { type: String, default: '' },   // general instructions text
    cooldownVideoUrl:{ type: String, default: '' },   // section-level video (legacy)
    cooldownItems: [{                                 // individual cooldown exercises
        id:       Number,
        name:     { type: String, default: '' },
        videoUrl: { type: String, default: '' },
    }],

    // ── Client feedback ────────────────────────────────────────────────────────
    rpe:        { type: Number, min: 1, max: 10, default: null },
    mood:       { type: String, default: '' },        // client's mood for the day
    isComplete: { type: Boolean, default: false },
    isMissed:   { type: Boolean, default: false },

    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
});
ClientWorkoutSchema.index({ clientId: 1, date: 1 }, { unique: true });
ClientWorkoutSchema.index({ clientId: 1, sourceProgramId: 1 }); // fast lookup during program re-sync
const ClientWorkout = mongoose.model('ClientWorkout', ClientWorkoutSchema);

const ProgramSchema = new mongoose.Schema({
    name: { type: String, required: true },
    description: { type: String, default: "" },
    tags: { type: String, default: "General" },
    weeks: [{
        weekNumber: Number,
        days: { type: Map, of: mongoose.Schema.Types.Mixed }
    }],
    clientCount: { type: Number, default: 0 },
    // Owning trainer. Programs are PRIVATE to their creator; the superadmin sees
    // every trainer's. Null means "unowned" — only the superadmin can see those,
    // so a missing value can never leak one trainer's programs to another.
    trainerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    createdBy: { type: String, default: "trainer" },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now }
});
const Program = mongoose.model('Program', ProgramSchema);

// --- Notification Schema ---
const NotificationSchema = new mongoose.Schema({
    trainerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    clientId:  { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    clientName: { type: String, required: true },
    type: {
        type: String,
        enum: [
            'workout_completed', 'workout_missed',
            'metric_resistance', 'nutrition_logged',
            'progress_photos', 'weight_update',
            'workout_comment', 'video_upload',
            'reported_issue', 'metric_inactivity',
            'program_assigned', 'client_created', 'rpe_submitted',
            'contact_inquiry', 'muscle_restriction', 'equipment_updated',
            'exercise_swapped',
            // Live sessions. NOTE: this enum is strict — a type missing from it makes
            // Notification.create() throw a ValidationError that createNotification()
            // swallows in its own try/catch, so you get NO notification and NO error.
            'live_session_missed', 'live_session_ended',
            // A client asking for a meal plan. The only notification that is a
            // REQUEST rather than a report, so it is the one worth acting on.
            'meal_plan_requested'
        ],
        required: true
    },
    title:   { type: String, required: true },
    message: { type: String, default: '' },
    data:    { type: mongoose.Schema.Types.Mixed, default: {} },
    isRead:  { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now }
});
NotificationSchema.index({ trainerId: 1, isRead: 1, createdAt: -1 });
const Notification = mongoose.model('Notification', NotificationSchema);

// --- Live Session (WebRTC call) Schema ---
// One document per call ATTEMPT, created the moment an invite is sent — not when
// the call connects. That's deliberate: a call that was never answered is exactly
// the thing the callee needs a record of.
const CallSessionSchema = new mongoose.Schema({
    callerId:  { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    calleeId:  { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    // Denormalised so a trainer's call history is one indexed query, no join.
    trainerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    callerName: { type: String, default: '' },
    calleeName: { type: String, default: '' },
    status: {
        type: String,
        enum: ['ringing', 'active', 'ended', 'declined', 'missed', 'failed'],
        default: 'ringing'
    },
    startedAt:   { type: Date, default: Date.now }, // invite sent
    answeredAt:  { type: Date, default: null },     // callee accepted
    endedAt:     { type: Date, default: null },
    durationSec: { type: Number, default: 0 },
    endedBy:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    // Reported by the browser from the selected ICE candidate pair. This is how you
    // learn your REAL TURN relay rate, which is the only thing TURN costs money on.
    connectionType: { type: String, enum: ['p2p', 'relay', 'unknown'], default: 'unknown' },
    failureReason:  { type: String, default: '' },
});
CallSessionSchema.index({ trainerId: 1, startedAt: -1 });
CallSessionSchema.index({ calleeId: 1, startedAt: -1 });
// Finding "is either party already busy?" on every invite.
CallSessionSchema.index({ status: 1, callerId: 1, calleeId: 1 });
const CallSession = mongoose.model('CallSession', CallSessionSchema);

// --- Weight/Metrics Log Schema ---
const WeightLogSchema = new mongoose.Schema({
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    date: { type: String, required: true },
    weight: { type: Number, required: true },
    bodyFat: { type: Number, default: null },
    notes: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now }
});
WeightLogSchema.index({ clientId: 1, date: -1 });
const WeightLog = mongoose.model('WeightLog', WeightLogSchema);

// --- Nutrition Log Schema ---
const NutritionLogSchema = new mongoose.Schema({
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    date: { type: String, required: true },
    calories: { type: Number, default: 0 },
    protein: { type: Number, default: 0 },
    carbs: { type: Number, default: 0 },
    fat: { type: Number, default: 0 },
    water: { type: Number, default: 0 },
    notes: { type: String, default: '' },
    mood: { type: String, default: '' },
    meals: { type: mongoose.Schema.Types.Mixed, default: {} },
    // Extra exercise the client logged beyond their plan (e.g. a long run).
    // `exercise` holds the detail [{name, calories}]; `exerciseCalories` is the
    // total burned, used to widen the day's calorie budget.
    exercise: { type: mongoose.Schema.Types.Mixed, default: [] },
    exerciseCalories: { type: Number, default: 0 },
    // Optimistic-concurrency counter, bumped on every write.
    //
    // Why: both clients send the WHOLE `meals` array on every change, and the
    // server $set it. Two devices with the day open — or one stale tab — meant the
    // second save silently erased whatever the first had added. No error, no clue.
    //
    // A client that sends `baseRev` gets a 409 instead of clobbering. A client that
    // omits it keeps the old behaviour, so nothing breaks before both apps ship.
    rev: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now }
});
NutritionLogSchema.index({ clientId: 1, date: -1 });
// One log per client per day. The append routes upsert concurrently, and without
// this two simultaneous first-writes could create two documents for the same day.
// Verified against live data before adding: 0 duplicate (clientId, date) pairs.
NutritionLogSchema.index({ clientId: 1, date: 1 }, { unique: true });
const NutritionLog = mongoose.model('NutritionLog', NutritionLogSchema);

// Reusable meal combos a client saves to re-log identical meals in one tap.
// Stores each ingredient individually so the client can edit before re-adding.
const SavedMealSchema = new mongoose.Schema({
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    name:     { type: String, required: true },
    mealSlot: { type: String, default: '' }, // which meal it was saved from (e.g. "Desayuno")
    foods: [{
        name: String, calories: Number, protein: Number, carbs: Number, fat: Number,
        servingAmount: Number, servingUnit: String,
    }],
}, { timestamps: true });
SavedMealSchema.index({ clientId: 1, createdAt: -1 });
const SavedMeal = mongoose.model('SavedMeal', SavedMealSchema);

// --- Recipe Schema ---
// The trainer's own recipe book: a photo, what goes in it, and what that adds up
// to. Deliberately NO method/steps — these exist so a client can see an idea and
// put it straight into their diary, not to be cooked from.
//
// The macros are NOT stored. They are summed from the ingredients on every read
// (`recipeTotals`), because a stored copy drifts the moment an ingredient is
// edited, and a wrong calorie count on a coach's recommendation is worse than no
// recommendation. Summing twenty numbers costs nothing.
const RecipeSchema = new mongoose.Schema({
    // Owner. Recipes are PRIVATE to their trainer; a client sees their own
    // trainer's book and nobody else's. Superadmin sees every trainer's.
    trainerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    name:      { type: String, required: true, trim: true },
    // One or two lines of why this recipe is worth making — the thing a coach says
    // when they hand it over. Not a method; the recipe is still ingredients only.
    description: { type: String, default: '' },
    // Cloudinary URL. Optional — a recipe with no photo falls back to a branded
    // placeholder rather than a broken image (same choice as blog covers).
    image:     { type: String, default: '' },
    imagePos:  { type: String, default: '50% 50%' },   // CSS object-position for framing
    // Which way the photo stands. A phone shoots portrait by default, and forcing
    // those into a landscape band crops the plate out of the picture — so the card,
    // the detail sheet and the editor all size their frame from this.
    imageAspect: { type: String, enum: ['landscape', 'portrait'], default: 'landscape' },
    // Free-form, e.g. "Sin lactosa", "Rápido", "Alto en proteína".
    tags:      { type: [String], default: [] },
    // Which meal it suits ("Desayuno", "Merienda AM", …) or '' for any.
    mealSlot:  { type: String, default: '' },
    // How many people the ingredient list feeds; macros are reported per serving.
    servings:  { type: Number, default: 1, min: 1 },
    ingredients: [{
        name:     { type: String, default: '' },
        amount:   { type: Number, default: 0 },
        unit:     { type: String, default: 'g' },
        calories: { type: Number, default: 0 },
        protein:  { type: Number, default: 0 },
        carbs:    { type: Number, default: 0 },
        fat:      { type: Number, default: 0 },
        // 'seco' | 'cocido' | 'na' | ''. Inherited from the library food when the
        // ingredient was picked from it, asked for when it was typed by hand.
        state:    { type: String, enum: ['seco', 'cocido', 'na', ''], default: '' },
    }],
    // Soft delete: a recipe a client already cooked from should never vanish out
    // of the trainer's history because of one mis-tap.
    isArchived: { type: Boolean, default: false },
}, { timestamps: true });
RecipeSchema.index({ trainerId: 1, isArchived: 1, name: 1 });
const Recipe = mongoose.model('Recipe', RecipeSchema);

// --- Meal Prep -------------------------------------------------------------
// A multi-week plan a trainer hands to a client: every week has its own targets
// and TWO prep options that hit the same numbers, so the week can be cooked in
// two batches instead of eating the same plate seven nights running.
//
// A plate is a short list of ELEMENTS, each with a role (protein / carb / fat /
// vegetable / free). The role is what lets a plate be swapped one food at a time
// and lets the amounts be rewritten for a client whose macros are not the week's.
//
// Still no macro numbers on an element: the week's targets and the client's own
// goals are what scaling reads, and counting what was actually eaten stays in the
// diary, against the food database.
const MealPlanSchema = new mongoose.Schema({
    trainerId:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    name:        { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    weeks: [{
        week:      { type: Number, default: 1 },
        objective: { type: String, default: '' },
        // Informational only — nothing is computed from these. They are what the
        // client is told to aim for; the diary still counts what they actually ate.
        calories:  { type: Number, default: 0 },
        protein:   { type: Number, default: 0 },
        carbs:     { type: Number, default: 0 },
        fat:       { type: Number, default: 0 },
        deficit:   { type: Number, default: 0 },
        options: [{
            key:   { type: String, default: 'A' },
            label: { type: String, default: '' },
            meals: [{
                slot: { type: String, default: '' },
                // The plate as one sentence. Rebuilt from the elements on every
                // save, so anything that still reads text keeps working, and it is
                // all a plan written before elements existed has.
                text: { type: String, default: '' },
                items: [{
                    name:   { type: String, default: '' },
                    amount: { type: Number, default: 0 },
                    unit:   { type: String, default: '' },
                    // 'seco' | 'cocido' | 'na' | ''. "1 taza arroz" is two different
                    // plates depending on this, so the plate says which.
                    state:  { type: String, enum: ['seco', 'cocido', 'na', ''], default: '' },
                    // protein | carb | fat | veg | free — which weekly target this
                    // element scales against, or none.
                    role:   { type: String, default: 'free' },
                    // Swaps the trainer wrote for THIS element. The other prep's
                    // element in the same slot and role is always offered too, so a
                    // plan with no alternatives still answers "not this one".
                    alternatives: [{
                        name:   { type: String, default: '' },
                        amount: { type: Number, default: 0 },
                        unit:   { type: String, default: '' },
                        role:   { type: String, default: 'free' },
                        state:  { type: String, enum: ['seco', 'cocido', 'na', ''], default: '' },
                    }],
                }],
                // Plate-level alternatives, from before elements. Still offered.
                alternatives: { type: [String], default: [] },
            }],
        }],
    }],
    isArchived:  { type: Boolean, default: false },
}, { timestamps: true });
MealPlanSchema.index({ trainerId: 1, isArchived: 1, name: 1 });
const MealPlan = mongoose.model('MealPlan', MealPlanSchema);

// One client, one running plan. The assignment — not the plan — carries what the
// client changed, so a swap is private to them and the trainer's plan stays the
// plan for everyone else on it.
const MealPlanAssignmentSchema = new mongoose.Schema({
    // Null while a client has only ASKED for a plan. One row per client either
    // way, so a request and the plan that answers it are the same document and
    // cannot drift apart.
    planId:    { type: mongoose.Schema.Types.ObjectId, ref: 'MealPlan', default: null },
    clientId:  { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    trainerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    // 'requested' is a client knocking on the door; 'ready' is the trainer
    // having opened it. Nothing of the plan reaches the client until 'ready',
    // which is the whole point: a meal plan is prescribed, not collected.
    // Default 'ready' so every assignment made before this existed keeps working.
    status:      { type: String, enum: ['requested', 'ready'], default: 'ready' },
    requestedAt: { type: Date, default: null },
    preparedAt:  { type: Date, default: null },
    // The macros this client's plates were written against, FROZEN at the moment
    // the trainer prepared them — normally copied from the goals their latest
    // evaluation produced. Frozen rather than read live so a new weigh-in cannot
    // silently rewrite somebody's dinner; re-preparing is the trainer's call.
    // All zero means fall back to the client's own macroSettings, which is what
    // a plan assigned before preparation existed still does.
    goals: {
        calories: { type: Number, default: 0 },
        protein:  { type: Number, default: 0 },
        carbs:    { type: Number, default: 0 },
        fat:      { type: Number, default: 0 },
    },
    // Which evaluation those goals came from, so the trainer can be told when a
    // newer one has landed.
    evalDate: { type: String, default: '' },
    // The trainer overruling the arithmetic, one element at a time. Keyed by
    // where the element sits AND what it is called, the same way a swap is: this
    // is the personalisation, since every client eats much the same foods in
    // different amounts.
    amounts: [{
        week:   { type: Number, default: 1 },
        option: { type: String, default: 'A' },
        slot:   { type: String, default: '' },
        name:   { type: String, default: '' },
        amount: { type: Number, default: 0 },
    }],
    // 'YYYY-MM-DD'. Which week the client is on is counted from here, so the plan
    // advances on its own and nobody has to remember to move them along.
    startDate: { type: String, default: '' },
    option:    { type: String, default: 'A' },
    // Keyed by week + slot + the NAME of the element being replaced, and holding
    // the replacement outright. Keying on the name rather than a position is what
    // makes "I don't eat oatmeal" follow the oatmeal: it applies in whichever prep
    // the oatmeal appears in, and flipping between prep A and prep B does not undo
    // it. An empty `from` is a whole-plate swap, which is what plans written before
    // elements existed still use.
    swaps: [{
        week:   { type: Number, default: 1 },
        slot:   { type: String, default: '' },
        from:   { type: String, default: '' },
        text:   { type: String, default: '' },
        amount: { type: Number, default: 0 },
        unit:   { type: String, default: '' },
        role:   { type: String, default: 'free' },
        // The replacement brings its own, so a client who swaps dry rice for
        // cooked quinoa is not left reading the state of the food they removed.
        state:  { type: String, enum: ['seco', 'cocido', 'na', ''], default: '' },
    }],
}, { timestamps: true });
const MealPlanAssignment = mongoose.model('MealPlanAssignment', MealPlanAssignmentSchema);

// ONE serving of one ingredient. Both the card and "añadir a mi diario" go
// through this, which is the only way the number a client is promised and the
// number that lands in their day can be the same.
//
// Nothing rounds any more, so no half has to be engineered away: the card, the
// diary entry and the day's total are all the same arithmetic carried through.
// (This used to round calories per ingredient, specifically so that no .5 ever
// reached MongoDB's $round — which is banker's rounding and turned 194.5 into
// 194 while the browser's Math.round made it 195. With neither rounding, the
// problem it was dodging does not exist.)

// Anything that is not the string 'portrait' is a landscape frame — an unknown
// value must never reach the enum and fail the save.
const cleanAspect = (v) => (String(v || '').trim() === 'portrait' ? 'portrait' : 'landscape');

// Units, scaling and the "a blank is not a zero" rule, loaded from the very file
// the browser runs — so the server and the screens cannot disagree. Defined up
// here because recipeServingOf below needs it.
const FoodScale = (() => {
    const sandbox = {};
    new Function('self', fs.readFileSync(path.join(__dirname, 'public', 'food-scale.js'), 'utf8'))(sandbox);
    return sandbox.FoodScale;
})();

const recipeServingOf = (ing, servings) => {
    const per = Math.max(1, Number(servings) || 1);
    // Divided, not rounded. A recipe for 4 whose chicken is 650 g gives 162.5 g
    // a serving, and 162.5 is the answer — the app does not get to call it 163.
    // `clean` only removes binary floating-point noise. Mirrored in public/app.js.
    const one = (v) => FoodScale.clean((Number(v) || 0) / per);
    return {
        calories: one(ing?.calories),
        protein:  one(ing?.protein),
        carbs:    one(ing?.carbs),
        fat:      one(ing?.fat),
        amount:   one(ing?.amount),
    };
};

// Per-serving macros, summed from the ingredients. The one place this is computed.
const recipeTotals = (recipe) => {
    const t = { calories: 0, protein: 0, carbs: 0, fat: 0 };
    (recipe?.ingredients || []).forEach((i) => {
        const one = recipeServingOf(i, recipe?.servings);
        t.calories += one.calories;
        t.protein  += one.protein;
        t.carbs    += one.carbs;
        t.fat      += one.fat;
    });
    // Summed, not rounded — these are what a recipe card shows and what a client
    // adds to their diary, so they have to be the sum of the ingredients.
    return {
        calories: FoodScale.clean(t.calories),
        protein:  FoodScale.clean(t.protein),
        carbs:    FoodScale.clean(t.carbs),
        fat:      FoodScale.clean(t.fat),
    };
};

// Shape a recipe for the wire: a plain object plus its computed macros.
const recipeOut = (doc) => {
    const r = doc.toObject ? doc.toObject() : doc;
    return { ...r, macros: recipeTotals(r) };
};

// Meal-recommender usage counters for cost caps: one 'global' doc per month and
// one 'client' doc per client per day. Drives the daily + monthly limits.
const AiUsageSchema = new mongoose.Schema({
    scope:    { type: String, required: true },                                  // 'global' | 'client'
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    period:   { type: String, required: true },                                  // 'YYYY-MM' (global) | 'YYYY-MM-DD' (client)
    count:    { type: Number, default: 0 },
});
AiUsageSchema.index({ scope: 1, clientId: 1, period: 1 }, { unique: true });
const AiUsage = mongoose.model('AiUsage', AiUsageSchema);

// --- Body Measurement Log Schema ---
const BodyMeasurementSchema = new mongoose.Schema({
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    date: { type: String, required: true },
    weight: { type: Number, default: null },
    bodyFat: { type: Number, default: null },
    bmi: { type: Number, default: null },
    pecho: { type: String, default: '' },
    biceps: { type: String, default: '' },
    cintura: { type: String, default: '' },
    cadera: { type: String, default: '' },
    quads: { type: String, default: '' },
    calves: { type: String, default: '' },
    notes: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now }
});
BodyMeasurementSchema.index({ clientId: 1, date: 1 });
const BodyMeasurement = mongoose.model('BodyMeasurement', BodyMeasurementSchema);

// --- Progress Photo Schema ---
const ProgressPhotoSchema = new mongoose.Schema({
    clientId:           { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    date:               { type: String, required: true },
    imageData:          { type: String, required: true }, // Cloudinary secure_url (legacy docs may hold base64)
    cloudinaryPublicId: { type: String, default: null },  // used to delete from Cloudinary on photo delete
    notes:              { type: String, default: '' },
    category:           { type: String, default: 'general' },
    createdAt:          { type: Date, default: Date.now }
});
ProgressPhotoSchema.index({ clientId: 1, date: -1 });
const ProgressPhoto = mongoose.model('ProgressPhoto', ProgressPhotoSchema);

// --- Shared Food Library Schema ---
// Stores foods logged manually or from search, shared across all platform users.
const FoodLibrarySchema = new mongoose.Schema({
    name:      { type: String, required: true },
    nameNorm:  { type: String, required: true },   // accent-stripped lowercase, used for dedup + search
    calories:  { type: Number, default: 0 },        // the macros FOR servingAmount servingUnit (below)
    protein:   { type: Number, default: 0 },
    carbs:     { type: Number, default: 0 },
    fat:       { type: Number, default: 0 },
    // What amount the numbers above describe ("99 cal" FOR 10 oz). Without it a library
    // food was re-read as "per 100 g" no matter how it had been logged — the cause of
    // "I picked 10 oz and it showed 3.5 oz with the same numbers". 0 / '' = not known
    // (every entry saved before this field existed, and any saved by an older app).
    servingAmount: { type: Number, default: 0 },
    servingUnit:   { type: String, default: '' },
    // How the food was WEIGHED: 'seco' | 'cocido' | 'na' | '' (nobody has said).
    // A cup of rice is ~205 g dry and ~160 g cooked, and the dry cup carries about
    // three times the carbohydrate — so macros without this are macros you cannot
    // act on. '' is not 'na': 'na' is somebody deciding the question is meaningless
    // for this food, '' is every entry saved before the field existed.
    state:     { type: String, enum: ['seco', 'cocido', 'na', ''], default: '' },
    timesUsed: { type: Number, default: 1 },       // popularity counter
    updatedAt: { type: Date, default: Date.now }
}, { timestamps: true });
FoodLibrarySchema.index({ nameNorm: 1 }, { unique: true });
const FoodLibrary = mongoose.model('FoodLibrary', FoodLibrarySchema);

// --- Personal Food Library Schema ---
// Per-client foods they've logged and manually saved for reuse (not shared).
const PersonalFoodLibrarySchema = new mongoose.Schema({
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true },
    calories: { type: Number, default: 0 },
    protein: { type: Number, default: 0 },
    carbs: { type: Number, default: 0 },
    fat: { type: Number, default: 0 },
    servingSize: { type: Number, default: 100 },      // grams or units
    servingUnit: { type: String, default: 'g' },      // g, oz, portions, etc.
    // 'seco' | 'cocido' | 'na' | ''. Same meaning as on FoodLibrary.
    state:       { type: String, enum: ['seco', 'cocido', 'na', ''], default: '' },
    timesUsed: { type: Number, default: 1 },          // self-learning counter
    submittedToCommunity: { type: Boolean, default: false },
    communityFoodId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodLibrary', default: null },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now }
}, { timestamps: true });
PersonalFoodLibrarySchema.index({ clientId: 1, createdAt: -1 });
PersonalFoodLibrarySchema.index({ clientId: 1, name: 1 }, { unique: true });
const PersonalFoodLibrary = mongoose.model('PersonalFoodLibrary', PersonalFoodLibrarySchema);

// --- Blog Post Schema ---
const BlogPostSchema = new mongoose.Schema({
    title:       { type: String, required: true },
    slug:        { type: String, required: true, unique: true },
    category:    { type: String, default: 'General' },
    excerpt:     { type: String, default: '' },
    // Cover image (Cloudinary URL). Optional — posts without one fall back to a
    // branded gradient placeholder rather than a broken/empty card.
    coverImage:  { type: String, default: '' },
    // How the cover is framed inside the card's 16:9 window. `coverPos` is a CSS
    // object-position ("50% 35%") and doubles as the zoom's transform-origin, so
    // zooming happens around whatever the author centred on. Defaults reproduce
    // the old behaviour exactly, which is why existing posts need no migration.
    coverPos:    { type: String, default: '50% 50%' },
    // 1 = fills the 16:9 window. Below 1 pulls back and the card's brand
    // gradient shows around the photo; above 1 pushes in.
    coverZoom:   { type: Number, default: 1, min: 0.3, max: 3 },
    content:     { type: String, required: true },
    published:   { type: Boolean, default: false },
    publishedAt: { type: Date },
    // Why this exists separately from the automatic `updatedAt`:
    // `updatedAt` bumps on ANY write — a cover repositioned, a category renamed,
    // a schema migration backfilling a new field. Two posts here both read
    // 2026-09-03 00:13 to the minute because adding coverPos/coverZoom touched
    // every document, and the public site then told readers both articles had
    // been revised that day. They had not.
    //
    // `updatedAt` is a database fact. "Actualizado" is an editorial claim. Only a
    // change to the title, excerpt or body sets this one.
    contentUpdatedAt: { type: Date, default: null },
}, { timestamps: true });
const BlogPost = mongoose.model('BlogPost', BlogPostSchema);

// --- Group Schema ---
const GroupSchema = new mongoose.Schema({
    name: { type: String, required: true, unique: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    createdAt: { type: Date, default: Date.now }
});
const Group = mongoose.model('Group', GroupSchema);

// --- Payment / Invoice Schema ---
const PaymentSchema = new mongoose.Schema({
    clientId:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    trainerId:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    amount:      { type: Number, required: true },                             // in USD
    status:      { type: String, enum: ['pending', 'paid', 'overdue'], default: 'pending' },
    method:      { type: String, default: '' },                               // 'ath_movil' | 'venmo' | 'paypal' | 'cash' | 'other'
    periodLabel: { type: String, default: '' },                               // e.g. "Mayo 2026"
    dueDate:     { type: String, required: true },                            // YYYY-MM-DD
    paidDate:    { type: String, default: null },                             // YYYY-MM-DD when marked paid
    notes:       { type: String, default: '' },
    // Written only when the client deletes their own account. The Payment row
    // survives (it is a financial record of work that was really done and
    // really paid for) but its clientId then points at nothing, so the name is
    // snapshotted here or the invoice list shows a blank row forever.
    clientNameSnapshot: { type: String, default: '' },
    createdAt:   { type: Date, default: Date.now },
    // ── Stripe fields ──────────────────────────────────────────────────────────
    type:                    { type: String, enum: ['manual','subscription','one_time','stripe_invoice','trial'], default: 'manual' },
    planLabel:               { type: String, default: '' },         // e.g. "Monthly Coaching Plan"
    stripeCheckoutSessionId: { type: String, default: null },
    stripePaymentIntentId:   { type: String, default: null },
    stripeSubscriptionId:    { type: String, default: null },
    stripeInvoiceId:         { type: String, default: null },
    stripePaymentLink:       { type: String, default: null },       // Hosted Checkout / Invoice URL
    trialDays:               { type: Number, default: 0 },
    // ── PayPal fields ──────────────────────────────────────────────────────────
    paypalOrderId:           { type: String, default: null },       // one-time order id
    paypalSubscriptionId:    { type: String, default: null },       // recurring subscription id
    paypalSaleId:            { type: String, default: null },       // per-cycle sale id (dedupes renewals)
});
PaymentSchema.index({ trainerId: 1, dueDate: -1 });
// Every dedupe in the payment paths was check-then-act in application code:
//   if (await Payment.findOne(dedupeQuery)) return;
// Two concurrent webhook deliveries can both pass that check and both write.
// These make the duplicate IMPOSSIBLE rather than unlikely — the second insert
// throws instead of corrupting the ledger.
//
// ⚠️ PARTIAL, NOT SPARSE. `sparse` only skips documents where the field is
// ABSENT, and these fields default to `null` in the schema — so null is a
// present value and the SECOND manual invoice collides with the first on a
// duplicate `null`. That took down invoice creation entirely the first time it
// was tried. A $type:'string' partial filter indexes only real ids.
const externalIdIndex = (field) => PaymentSchema.index(
    { [field]: 1 },
    { unique: true, partialFilterExpression: { [field]: { $type: 'string' } } }
);
externalIdIndex('stripeCheckoutSessionId');
externalIdIndex('stripeInvoiceId');
externalIdIndex('paypalOrderId');
externalIdIndex('paypalSaleId');
const Payment = mongoose.model('Payment', PaymentSchema);

// Carries self-serve signup details across the PayPal approval redirect (TTL 24h).
const PendingSignupSchema = new mongoose.Schema({
    ref:       { type: String, required: true, unique: true }, // PayPal order/subscription id, or an ATH Móvil code
    kind:      { type: String, enum: ['order', 'subscription', 'athmovil'], required: true },
    name:      { type: String, default: '' },
    lastName:  { type: String, default: '' },
    email:     { type: String, required: true },
    planId:    { type: String, required: true },
    // ── ATH Móvil (manual confirmation) ──────────────────────────────────────
    // ATH Móvil has no self-serve API without a merchant account, so this path is
    // deliberately manual: the client is shown a handle, an amount and a reference
    // code; the trainer confirms once the transfer lands. NO account is created
    // until then — same rule as every other path: pay first, provision second.
    amount:    { type: Number, default: 0 },
    // 'awaiting' -> the client says they sent it; the trainer has not confirmed.
    status:    { type: String, enum: ['awaiting', 'confirmed', 'cancelled'], default: 'awaiting' },
    claimedAt: { type: Date, default: null },   // when the client pressed "ya envié el pago"
    // NO field-level `expires:` here — see the index below. A field-level `expires`
    // builds its own { createdAt: 1 } TTL index, which auto-generates the SAME name
    // (`createdAt_1`) as the partial index below. Mongo cannot hold two different
    // specs under one name, so the unfiltered one won and the partial one failed
    // silently every boot — meaning ATH Móvil rows WERE being swept after 24h,
    // which is the exact opposite of the intent.
    createdAt: { type: Date, default: Date.now },
});
// ATH Móvil requests must NOT be swept by the 24h TTL that exists for PayPal
// redirects — a bank transfer can easily take longer than a day to be confirmed.
// Named explicitly so a future field-level `expires` collides loudly instead of
// quietly replacing this.
PendingSignupSchema.index({ createdAt: 1 }, {
    name: 'pendingsignup_ttl_paypal_only',
    expireAfterSeconds: 60 * 60 * 24,
    partialFilterExpression: { kind: { $in: ['order', 'subscription'] } },
});
const PendingSignup = mongoose.model('PendingSignup', PendingSignupSchema);

// Tiny key/value store — caches the lazily-created PayPal billing plan id.
const AppSettingSchema = new mongoose.Schema({ key: { type: String, unique: true }, value: String });
const AppSetting = mongoose.model('AppSetting', AppSettingSchema);

// =============================================================================
// 2. API ROUTES
// =============================================================================

// --- Helper: Send email via Resend API ---
// Escape untrusted text before interpolating it into an email's HTML body.
// The contact form is public and unauthenticated, so anything a stranger types
// would otherwise be injected as live markup into the inbox that receives it —
// most usefully by an attacker as a disguised link.
const escapeEmailHtml = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const sendEmail = async ({ from, to, subject, html, text, replyTo }) => {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) throw new Error('RESEND_API_KEY is not set in environment variables.');
    const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            from: from || 'FitBySuárez <noreply@fitbysuarez.com>',
            to: Array.isArray(to) ? to : [to],
            subject,
            html,
            ...(text ? { text } : {}),
            ...(replyTo ? { reply_to: replyTo } : {})
        })
    });
    if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || `Resend error ${res.status}`);
    }
    return res.json();
};

// --- Helper: Validate password strength ---
const validatePassword = (pw) => {
    if (!pw || pw.length < 8)      return 'La contraseña debe tener al menos 8 caracteres.';
    if (!/[a-zA-Z]/.test(pw))      return 'La contraseña debe incluir al menos una letra.';
    if (!/[0-9]/.test(pw))         return 'La contraseña debe incluir al menos un número.';
    if (!/[^a-zA-Z0-9]/.test(pw))  return 'La contraseña debe incluir al menos un carácter especial (!@#$%...).';
    return null; // null = valid
};

// --- Helper: the one spelling of an email address ---
// Every place that LOOKS UP a user lowercases and trims first — login, forgot-password,
// update-password — so every place that WRITES one has to as well. When it didn't, a
// client created as "Alex@Gmail.com" was stored with the capitals and then could never
// be found again: login queries the lowercase form and misses, and forgot-password
// misses too but answers "si existe una cuenta..." by design, so the account looked
// fine and simply never worked. Self-serve signup already did this inline (cleanEmail).
const normEmail = (e) => String(e ?? '').toLowerCase().trim();

// --- Helper: Generate random password ---
const generateTempPassword = () => {
    return crypto.randomBytes(4).toString('hex'); // 8-char random string like "a3f1b9c2"
};

// --- Helper: Create a notification for the trainer ---
const createNotification = async ({ clientId, clientName, type, title, message, data }) => {
    try {
        // Route to the client's OWN trainer. Picking the first trainer in the
        // collection sent every notification to one arbitrary account — with more
        // than one trainer that both misdelivers and leaks other trainers' client
        // names. Fall back to any trainer only when the client has no owner.
        let ownerId = null;
        if (clientId) ownerId = (await User.findById(clientId).select('trainerId'))?.trainerId || null;
        if (!ownerId) {
            const fallback = await User.findOne({ role: 'trainer' }).select('_id');
            if (!fallback) { console.warn('No trainer found for notification'); return; }
            ownerId = fallback._id;
        }

        await Notification.create({
            trainerId: ownerId,
            clientId,
            clientName,
            type,
            title,
            message: message || '',
            data: data || {}
        });
        if (DEBUG) console.log(`Notification created: ${type} for ${clientName}`);
    } catch (err) {
        console.error('Error creating notification:', err);
    }
};

// ==========================================================================
// --- PUBLIC AUTH ROUTES (No token required) ---
// ==========================================================================

// Option C: Self-registration is disabled. Accounts are created by the trainer via invitation only.
app.post('/api/auth/register', (req, res) => {
    return res.status(403).json({ message: 'El registro público está deshabilitado. Contacta a tu entrenador para recibir una invitación.' });
});

// H-2+H-4: Login sets an HttpOnly cookie (token never exposed to JS) + rate limited
app.post('/api/auth/login', authLimiter, async (req, res) => {
    try {
        const { email, password } = req.body;
        // Reject non-string inputs explicitly (defense-in-depth vs. NoSQL operator
        // injection like { "$gt": "" }).
        if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
            return res.status(400).json({ message: 'Email and password are required' });
        }

        const user = await User.findOne({ email: email.toLowerCase().trim() });
        if (!user) return res.status(400).json({ message: 'Invalid credentials' });

        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) return res.status(400).json({ message: 'Invalid credentials' });

        const tokenPayload = { id: user._id, email: user.email, role: user.role };
        const token = jwt.sign(tokenPayload, JWT_SECRET, { expiresIn: '7d' });

        // H-2: Set HttpOnly cookie — JS cannot read this, so XSS can't steal it
        setAuthCookie(res, token);

        res.json({
            message: 'Login successful',
            // token intentionally omitted — delivered via cookie only
            user: {
                id: user._id,
                name: user.name,
                lastName: user.lastName,
                email: user.email,
                role: user.role,
                isSuperadmin: !!user.isSuperadmin,
                isFirstLogin: user.isFirstLogin,
                isActive: user.isActive !== false,
                profilePicture: user.profilePicture || ''
            }
        });
    } catch (error) { res.status(500).json({ message: 'Server error' }); }
});

// H-2: Logout — clears the auth cookie server-side
app.post('/api/auth/logout', (req, res) => {
    res.clearCookie('auth_token', { httpOnly: true, secure: IS_HTTPS, sameSite: IS_HTTPS ? 'strict' : 'lax' });
    res.json({ message: 'Logged out' });
});

// ==========================================================================
// --- ACCOUNT DELETION (the user's own account, from inside the app) -------
// ==========================================================================
//
// App Store Guideline 5.1.1(v): an app that supports account creation must
// also let the user delete that account from inside the app. Our exemption
// argument is real — there is no sign-up screen, a trainer creates the
// account — but it is an argument you win AFTER a rejection, which costs a
// review cycle. This is cheaper than the gamble.
//
// It is a HARD delete, not `isDeleted: true`. The trainer-side soft delete
// hides a client from a list; Apple means the data is gone, and a reviewer who
// asks what "deleted" means here has to get the real answer.
//
// The password is required again even though the request is authenticated. A
// phone left unlocked on a gym bench is the actual threat model, and this is
// the one action in the app that cannot be undone.
app.delete('/api/me', authenticateToken, async (req, res) => {
    try {
        const { password } = req.body || {};
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ message: 'Cuenta no encontrada.' });

        // The superadmin owns every program, recipe and meal plan in the
        // business. Deleting it would take the platform down with it.
        if (user.isSuperadmin) {
            return res.status(403).json({ message: 'La cuenta principal no se puede eliminar desde la app.' });
        }
        if (!password) return res.status(400).json({ message: 'Escribe tu contraseña para confirmar.' });
        // 403, NOT 401. The session is perfectly valid — it is the confirmation
        // that failed. Both clients treat a 401 as "your session expired" and
        // throw the user back to the sign-in screen, so answering 401 here
        // would log someone out for a typo instead of telling them about it.
        if (!(await bcrypt.compare(password, user.password))) {
            return res.status(403).json({ code: 'BAD_PASSWORD', message: 'Contraseña incorrecta.' });
        }

        const uid = user._id;

        // ── A trainer leaving must not take their clients with them ─────────
        // Their people and the work they built are the business's, not theirs;
        // deleting a trainer's programs would blank the calendar of every
        // client still following one. Everything transfers to the superadmin.
        if (user.role === 'trainer') {
            const admin = await User.findOne({ isSuperadmin: true }).select('_id');
            if (!admin) {
                return res.status(409).json({ message: 'No se puede eliminar: no hay cuenta principal a la cual transferir.' });
            }
            await Promise.all([
                User.updateMany({ trainerId: uid }, { $set: { trainerId: admin._id } }),
                Program.updateMany({ trainerId: uid }, { $set: { trainerId: admin._id } }),
                Recipe.updateMany({ trainerId: uid }, { $set: { trainerId: admin._id } }),
                MealPlan.updateMany({ trainerId: uid }, { $set: { trainerId: admin._id } }),
                MealPlanAssignment.updateMany({ trainerId: uid }, { $set: { trainerId: admin._id } }),
                Payment.updateMany({ trainerId: uid }, { $set: { trainerId: admin._id } }),
                Group.updateMany({ createdBy: uid }, { $set: { createdBy: admin._id } }),
                Notification.deleteMany({ trainerId: uid }),
            ]);
        }

        // ── Images live outside Mongo, so they are deleted outside it ───────
        // Best-effort on purpose: a Cloudinary hiccup must not leave the user
        // with an account they were told was deleted. An orphaned image is a
        // smaller problem than a deletion that silently failed.
        const photos = await ProgressPhoto.find({ clientId: uid }).select('cloudinaryPublicId').lean();
        for (const ph of photos) {
            if (!ph.cloudinaryPublicId) continue;
            try { await cloudinary.uploader.destroy(ph.cloudinaryPublicId, { type: 'upload', invalidate: true }); }
            catch (e) { console.error('account-delete: cloudinary photo', ph.cloudinaryPublicId, e.message); }
        }
        try {
            // Deterministic id, set by POST /api/me/profile-picture.
            await cloudinary.uploader.destroy(`fitbysuarez/profile-pictures/user_${uid}`, { type: 'upload', invalidate: true });
        } catch (e) { console.error('account-delete: cloudinary avatar', e.message); }

        // ── Everything the person themselves generated ──────────────────────
        await Promise.all([
            ClientWorkout.deleteMany({ clientId: uid }),
            WorkoutLog.deleteMany({ clientId: uid }),
            WeightLog.deleteMany({ clientId: uid }),
            NutritionLog.deleteMany({ clientId: uid }),
            SavedMeal.deleteMany({ clientId: uid }),
            BodyMeasurement.deleteMany({ clientId: uid }),
            ProgressPhoto.deleteMany({ clientId: uid }),
            PersonalFoodLibrary.deleteMany({ clientId: uid }),
            MealPlanAssignment.deleteMany({ clientId: uid }),
            AiUsage.deleteMany({ clientId: uid }),
            Notification.deleteMany({ clientId: uid }),
            CallSession.deleteMany({ $or: [{ callerId: uid }, { calleeId: uid }] }),
        ]);

        // Invoices stay — they record money that really moved — but they keep
        // the name rather than the person. See clientNameSnapshot.
        await Payment.updateMany(
            { clientId: uid },
            { $set: { clientNameSnapshot: `${user.name || ''} ${user.lastName || ''}`.trim() || 'Cuenta eliminada' } }
        );

        await User.findByIdAndDelete(uid);

        // The cookie is useless now, but leaving it set means the next request
        // from this browser carries a token for a user that does not exist.
        res.clearCookie('auth_token', { httpOnly: true, secure: IS_HTTPS, sameSite: IS_HTTPS ? 'strict' : 'lax' });
        console.log(`Account deleted: ${user.email} (${user.role})`);
        res.json({ message: 'Tu cuenta y tus datos fueron eliminados.' });
    } catch (e) {
        console.error('Error deleting account:', e);
        res.status(500).json({ message: 'No se pudo eliminar la cuenta. Intenta de nuevo.' });
    }
});

// ==========================================================================
// --- PASSWORD RECOVERY SYSTEM (Public — no token required) ---
// ==========================================================================

// FIX: Removed require() calls, using top-level imports. Fixed createTransporter typo.
app.post('/api/auth/forgot-password', authLimiter, async (req, res) => {
    try {
        const { email } = req.body;
        const user = await User.findOne({ email: email.toLowerCase() });
        if (!user) {
            // Don't reveal whether the email exists
            return res.json({ message: 'Si existe una cuenta con ese email, recibiras un enlace de recuperacion.' });
        }

        // Generate reset token and hash it before storing
        const resetToken = crypto.randomBytes(32).toString('hex');
        const hashedToken = crypto.createHash('sha256').update(resetToken).digest('hex');
        const resetTokenExpiry = Date.now() + 3600000; // 1 hour

        user.resetPasswordToken = hashedToken; // FIX: Store hashed token, not plaintext
        user.resetPasswordExpires = resetTokenExpiry;
        await user.save();

        // Send the RAW token in the email (user clicks link with raw token)
        const resetLink = `${APP_URL}/?token=${resetToken}`;
        const mailOptions = {
            from: 'FitBySuárez <noreply@fitbysuarez.com>',
            to: email,
            subject: 'Recuperación de Contraseña - FitBySuárez',
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
                    <div style="text-align: center; margin-bottom: 30px;">
                        <h1 style="color: #5e2d91; margin: 0;">FitBySuarez</h1>
                    </div>
                    <div style="background: #f9fafb; border-radius: 10px; padding: 30px;">
                        <h2 style="color: #111827; margin-top: 0;">Recuperacion de Contrasena</h2>
                        <p style="color: #4b5563; line-height: 1.6;">Hola ${user.name},</p>
                        <p style="color: #4b5563; line-height: 1.6;">Recibimos una solicitud para restablecer tu contrasena. Haz clic en el boton de abajo para crear una nueva contrasena:</p>
                        <div style="text-align: center; margin: 30px 0;">
                            <a href="${resetLink}" style="display: inline-block; background: linear-gradient(to right, #5e2d91, #3b82f6); color: white; padding: 14px 28px; text-decoration: none; border-radius: 8px; font-weight: bold;">Restablecer Contrasena</a>
                        </div>
                        <p style="color: #6b7280; font-size: 14px; line-height: 1.6;">O copia y pega este enlace en tu navegador:</p>
                        <p style="color: #3b82f6; word-break: break-all; font-size: 12px; background: white; padding: 10px; border-radius: 5px;">${resetLink}</p>
                        <div style="margin-top: 30px; padding-top: 20px; border-top: 1px solid #e5e7eb;">
                            <p style="color: #ef4444; font-size: 14px; margin: 0;">Este enlace expira en 1 hora</p>
                        </div>
                        <p style="color: #6b7280; font-size: 14px; margin-top: 20px;">Si no solicitaste restablecer tu contrasena, ignora este email.</p>
                    </div>
                    <div style="text-align: center; margin-top: 30px; color: #9ca3af; font-size: 12px;">
                        <p>FitBySuarez - Tu plataforma de entrenamiento personalizado</p>
                    </div>
                </div>
            `
        };

        await sendEmail(mailOptions);
        res.json({ message: 'Enlace de recuperacion enviado a tu email' });
    } catch (error) {
        console.error('Forgot password error:', error);
        res.status(500).json({ message: 'Error al procesar solicitud' });
    }
});

// FIX: Hash the new password with bcrypt before saving (was storing plaintext!)
// FIX: Compare incoming token against stored hash
app.post('/api/auth/reset-password', async (req, res) => {
    try {
        const { token, newPassword } = req.body;

        const pwError = validatePassword(newPassword);
        if (pwError) return res.status(400).json({ message: pwError });

        // Hash the incoming token to compare against stored hash
        const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

        // C-4: Atomically find AND clear the token in one operation — prevents replay attacks.
        // findOneAndUpdate with { new: false } returns the doc BEFORE the update.
        // If two concurrent requests arrive, only one will match (the other gets null).
        const user = await User.findOneAndUpdate(
            { resetPasswordToken: hashedToken, resetPasswordExpires: { $gt: Date.now() } },
            { $unset: { resetPasswordToken: 1, resetPasswordExpires: 1 } },
            { new: false }
        );

        if (!user) {
            return res.status(400).json({ message: 'El enlace de recuperacion es invalido o ha expirado' });
        }

        // Token was valid — now safely set the new password
        const hashed = await bcrypt.hash(newPassword, 10);
        await User.findByIdAndUpdate(user._id, { password: hashed, isFirstLogin: false });

        res.json({ message: 'Contrasena actualizada exitosamente' });
    } catch (error) {
        console.error('Reset password error:', error);
        res.status(500).json({ message: 'Error al actualizar contrasena' });
    }
});

// ==========================================================================
// --- INVITE SYSTEM (Public — no token required) ---
// ==========================================================================

// Returns the name and email for a valid invite token (used to pre-fill the setup card)
app.get('/api/auth/invite-info', async (req, res) => {
    try {
        const { token } = req.query;
        if (!token) return res.status(400).json({ message: 'Token requerido' });

        const hashedToken = crypto.createHash('sha256').update(token).digest('hex');
        const user = await User.findOne({
            inviteToken: hashedToken,
            inviteExpires: { $gt: Date.now() }
        });

        if (!user) return res.status(400).json({ message: 'Invitación inválida o expirada' });

        // `role` so the activation page can greet a trainer correctly — a trainer has no
        // trainer of their own, and "tu entrenador te ha dado acceso" reads as nonsense to
        // them. Safe to return unauthenticated: the caller holds this user's own
        // single-use invite token, so it tells them nothing they do not already know.
        res.json({ name: user.name, email: user.email, role: user.role });
    } catch (error) {
        console.error('Invite info error:', error);
        res.status(500).json({ message: 'Error al verificar invitación' });
    }
});

// Client accepts invite: validates token, sets their chosen password, auto-logs them in
app.post('/api/auth/accept-invite', inviteLimiter, async (req, res) => {
    try {
        const { token, password } = req.body;

        const pwError = validatePassword(password);
        if (pwError) return res.status(400).json({ message: pwError });

        const hashedToken = crypto.createHash('sha256').update(token).digest('hex');
        const user = await User.findOne({
            inviteToken: hashedToken,
            inviteExpires: { $gt: Date.now() }
        });

        if (!user) return res.status(400).json({ message: 'Invitación inválida o expirada' });

        user.password = await bcrypt.hash(password, 10);
        user.inviteToken = undefined;
        user.inviteExpires = undefined;
        user.isFirstLogin = false;
        await user.save();

        // Auto-login: set HttpOnly cookie so client lands directly in their dashboard
        const tokenPayload = { id: user._id, email: user.email, role: user.role };
        const jwtToken = jwt.sign(tokenPayload, JWT_SECRET, { expiresIn: '7d' });
        setAuthCookie(res, jwtToken);

        res.json({
            message: 'Cuenta activada exitosamente',
            // token intentionally omitted — delivered via cookie only
            user: {
                id: user._id,
                name: user.name,
                lastName: user.lastName,
                email: user.email,
                role: user.role,
                isFirstLogin: false,
                profilePicture: user.profilePicture || ''
            }
        });
    } catch (error) {
        console.error('Accept invite error:', error);
        res.status(500).json({ message: 'Error al activar cuenta' });
    }
});

// ==========================================================================
// --- PROTECTED AUTH ROUTES (Token required) ---
// ==========================================================================

// FIX: Now uses req.user.id from JWT instead of trusting userId from body
app.post('/api/auth/update-password', authenticateToken, async (req, res) => {
    try {
        const { newPassword } = req.body;
        const pwError = validatePassword(newPassword);
        if (pwError) return res.status(400).json({ message: pwError });
        const hashedPassword = await bcrypt.hash(newPassword, 10);
        await User.findByIdAndUpdate(req.user.id, { password: hashedPassword, isFirstLogin: false });
        res.json({ message: 'Password updated successfully' });
    } catch (error) { res.status(500).json({ message: 'Error updating password' }); }
});

// Admin: grant/revoke superadmin, or change a user's role.
// Superadmin is a FLAG layered on top of role — granting it never changes or
// removes the account's role, so a trainer who becomes superadmin stays a fully
// working trainer with their own clients.
const BOOTSTRAP_SUPERADMIN_EMAIL = 'fitbysuarez@gmail.com';

app.post('/api/admin/update-role', authenticateToken, async (req, res) => {
    try {
        const { targetEmail, newRole, superadmin } = req.body;

        // Normally superadmin-only. Bootstrap exception: while NO superadmin exists
        // yet, the designated owner account may promote itself once.
        const existing = await User.countDocuments({ isSuperadmin: true });
        const allowed = (await isSuperadmin(req))
            || (existing === 0 && req.user.email === BOOTSTRAP_SUPERADMIN_EMAIL);
        if (!allowed) return res.status(403).json({ message: 'Solo el superadmin puede hacer esto.' });

        const target = await User.findOne({ email: String(targetEmail || '').toLowerCase().trim() });
        if (!target) return res.status(404).json({ message: 'Usuario no encontrado.' });

        const updates = {};
        if (superadmin !== undefined) updates.isSuperadmin = !!superadmin;
        if (newRole !== undefined) {
            if (!['client', 'trainer'].includes(newRole)) {
                return res.status(400).json({ message: "role debe ser 'client' o 'trainer'." });
            }
            updates.role = newRole;
        }
        if (!Object.keys(updates).length) {
            return res.status(400).json({ message: 'Nada que actualizar.' });
        }

        // Never strip the last superadmin — that would lock everyone out of oversight.
        if (updates.isSuperadmin === false && target.isSuperadmin && existing <= 1) {
            return res.status(400).json({ message: 'No puedes quitar el último superadmin.' });
        }

        const saved = await User.findByIdAndUpdate(target._id, updates, { new: true })
            .select('email role isSuperadmin');
        res.json({ message: 'Actualizado', user: saved });
    } catch (error) {
        console.error('Error updating role:', error);
        res.status(500).json({ message: 'Error updating role' });
    }
});

// ==========================================================================
// --- PROTECTED: Send Welcome Email (Trainer only) ---
// ==========================================================================

app.post('/api/send-welcome', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    const { email, name, password } = req.body;
    const mailOptions = {
        from: 'FitBySuárez <noreply@fitbysuarez.com>',
        to: email,
        subject: 'Bienvenido a FitBySuarez',
        text: `Hola ${name},\n\nTu cuenta ha sido creada.\nAccede: ${APP_URL}\nUsuario: ${email}\nContrasena temporal: ${password}\n\nPor favor cambia tu contrasena al iniciar sesion.`,
        html: `
            <div style="font-family: Arial, sans-serif; padding: 20px; max-width: 600px; margin: 0 auto;">
                <h2 style="color: #5e2d91;">Bienvenido a FitBySuarez!</h2>
                <p>Hola ${name},</p>
                <p>Tu cuenta ha sido creada. Aqui estan tus credenciales:</p>
                <div style="background: #f9fafb; padding: 20px; border-radius: 8px; margin: 20px 0;">
                    <p><strong>Usuario:</strong> ${email}</p>
                    <p><strong>Contrasena temporal:</strong> ${password}</p>
                </div>
                <p style="color: #ef4444; font-weight: bold;">Por favor cambia tu contrasena al iniciar sesion por primera vez.</p>
                <a href="${APP_URL}" style="display: inline-block; background: #5e2d91; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; margin-top: 10px;">Ir a la App</a>
            </div>
        `
    };

    try {
        await sendEmail(mailOptions);
        res.status(200).json({ success: true, message: 'Email sent' });
    } catch (error) {
        console.error("Email Error:", error);
        res.status(500).json({ success: false, message: 'Failed to send email', error: error.toString() });
    }
});

// ==========================================================================
// --- PROTECTED: User Profile (Any authenticated user) ---
// ==========================================================================

// Tell the auth middleware how to ask "is this client deactivated?" (see middleware/auth.js).
// `=== false`, not `!isActive`: accounts that predate the field have it undefined and are active.
setAccountGate(async (id) => !!(await User.exists({ _id: id, isActive: false })));

// Who a deactivated client should contact, and how they can still pay. Env-overridable;
// the defaults are the same WhatsApp number the dashboards already link to.
const CONTACT_WHATSAPP = (process.env.CONTACT_WHATSAPP || '17875010725').replace(/\D/g, '');
const CONTACT_EMAIL    = process.env.CONTACT_EMAIL || 'suarezangel.se@gmail.com';

app.get('/api/me', authenticateToken, async (req, res) => {
    try {
        const user = await User.findById(req.user.id).select('-password -resetPasswordToken -resetPasswordExpires');
        if (!user) return res.status(404).json({ message: 'User not found' });

        // A deactivated client is shown a "contact your trainer" page instead of the app.
        // Everything that page needs rides on this response, because /api/me is one of
        // only two routes the auth middleware still lets them call.
        let inactiveExtras = {};
        if (user.role === 'client' && user.isActive === false) {
            const trainer = user.trainerId
                ? await User.findById(user.trainerId).select('paymentHandles').lean()
                : null;
            const h = trainer?.paymentHandles || {};
            inactiveExtras = {
                accountInactive: true,
                contact: { whatsapp: CONTACT_WHATSAPP, email: CONTACT_EMAIL },
                payHandles: {
                    athMovil:      (h.athMovilBusiness || h.athMovil || '').trim(),
                    athMovilPhone: (h.athMovilPhone || '').trim(),
                    venmo:         (h.venmo || '').trim(),
                    paypal:        (h.paypal || '').trim(),
                },
            };
        }

        // Surface which AI features are live, so the client UI can hide their entry points.
        res.json({
            ...user.toObject(),
            ...inactiveExtras,
            mealSuggestionEnabled: MEAL_SUGGESTION_ENABLED && !!anthropic,
            foodNlpEnabled:        FOOD_NLP_ENABLED && !!anthropic,
            foodScanEnabled:       FOOD_SCAN_ENABLED && !!anthropic,
            // The UI hides every call entry point unless this is exactly true.
            liveSessionsEnabled:   LIVE_SESSIONS_ENABLED,
        });
    } catch (error) {
        console.error('Error fetching profile:', error);
        res.status(500).json({ message: 'Error fetching profile' });
    }
});

// Record an "active day" and return the streak. Idempotent per day. The client
// sends its LOCAL date so the streak respects the user's timezone, not the server's.
app.post('/api/me/active', authenticateToken, async (req, res) => {
    try {
        const today = (typeof req.body?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.date))
            ? req.body.date
            : new Date().toISOString().split('T')[0];
        const user = await User.findById(req.user.id).select('lastActiveDate activityStreak longestStreak');
        if (!user) return res.status(404).json({ message: 'User not found' });

        if (user.lastActiveDate !== today) {
            // Yesterday, computed in UTC on the date string (timezone-safe).
            const d = new Date(today + 'T00:00:00Z');
            d.setUTCDate(d.getUTCDate() - 1);
            const yesterday = d.toISOString().split('T')[0];

            user.activityStreak = (user.lastActiveDate === yesterday) ? (user.activityStreak || 0) + 1 : 1;
            user.lastActiveDate = today;
            user.longestStreak = Math.max(user.longestStreak || 0, user.activityStreak);
            await user.save();
        }
        res.json({ activityStreak: user.activityStreak, longestStreak: user.longestStreak, lastActiveDate: user.lastActiveDate });
    } catch (error) {
        console.error('Error updating activity streak:', error);
        res.status(500).json({ message: 'Error updating activity' });
    }
});

app.put('/api/me', authenticateToken, async (req, res) => {
    try {
        // Safe profile fields any authenticated user can update
        // profilePicture is no longer accepted here — use POST /api/me/profile-picture instead
        const allowedFields = ['name', 'lastName', 'unitSystem', 'timezone', 'servingUnit', 'injuredMuscles', 'dietaryPreferences', 'restingHr',
                               // Onboarding wizard answers — the client fills these in about themselves.
                               'nickname', 'gender', 'birthday', 'height', 'weight', 'phone', 'goals', 'activityLevel', 'onboardedAt'];
        const updates = {};
        for (const key of allowedFields) {
            if (req.body[key] !== undefined) updates[key] = req.body[key];
        }
        // Allow clients to persist their own macro gram goals without overwriting
        // the trainer-computed ratios / calorie target / goal type.
        // Dot-notation keys make Mongoose only touch these three sub-fields.
        if (req.body.macroGoals) {
            const mg = req.body.macroGoals;
            if (mg.goalProtein !== undefined) updates['macroSettings.goalProtein'] = Number(mg.goalProtein);
            if (mg.goalCarbs   !== undefined) updates['macroSettings.goalCarbs']   = Number(mg.goalCarbs);
            if (mg.goalFat     !== undefined) updates['macroSettings.goalFat']     = Number(mg.goalFat);
        }
        // The chosen objective (mantener / deficit / superavit) and the ratios behind
        // it. This used to be refused here so a client could not overwrite what their
        // trainer had computed -- but the pill they pressed then never came back after
        // a reload, because `goal` is exactly what paints the selected pill. Whoever
        // presses "Aplicar metas" owns the choice; the trainer can always re-apply from
        // the client's own card, which writes through /api/clients/:id.
        //
        // Rebuilt field by field rather than trusted: this is user-supplied data that
        // gets stored and served back. An out-of-range value is dropped, not clamped,
        // so a bad payload leaves the stored setting alone instead of inventing one.
        if (req.body.macroSettings) {
            const GOALS = ['maintain', 'cut250', 'cut500', 'bulk250', 'bulk500'];
            const msIn  = req.body.macroSettings;
            if (typeof msIn.goal === 'string' && GOALS.includes(msIn.goal)) {
                updates['macroSettings.goal'] = msIn.goal;
            }
            // Ratios are fractions (0.4), not percentages. Accept them only as a
            // complete, coherent set -- a lone proteinRatio would silently stop the
            // three summing to 1 and every gram target computed from them would drift.
            const r = ['proteinRatio', 'fatRatio', 'carbRatio'].map(k => Number(msIn[k]));
            if (r.every(n => isFinite(n) && n >= 0 && n <= 1) && Math.abs(r[0] + r[1] + r[2] - 1) < 0.02) {
                updates['macroSettings.proteinRatio'] = r[0];
                updates['macroSettings.fatRatio']     = r[1];
                updates['macroSettings.carbRatio']    = r[2];
            }
            const tc = Number(msIn.targetCal);
            if (isFinite(tc) && tc >= 800 && tc <= 10000) updates['macroSettings.targetCal'] = Math.round(tc);
            for (const [k, lo, hi] of [['goalProtein', 0, 1000], ['goalCarbs', 0, 2000], ['goalFat', 0, 1000]]) {
                const v = Number(msIn[k]);
                if (isFinite(v) && v >= lo && v <= hi) updates['macroSettings.' + k] = Math.round(v);
            }
        }
        // Interval presets. This is user-supplied data that gets stored and served
        // back, so it is rebuilt field by field rather than trusted: a bounded
        // number of presets, a bounded name, and every duration coerced to a
        // number, clamped, and snapped to the 5-second grid the UI offers. A
        // client cannot smuggle extra keys or a 10MB name into their own document.
        if (Array.isArray(req.body.intervalPresets)) {
            const snap5 = (v, lo, hi, dflt) => {
                const n = Number(v);
                if (!isFinite(n)) return dflt;
                return Math.min(hi, Math.max(lo, Math.round(n / 5) * 5));
            };
            updates.intervalPresets = req.body.intervalPresets.slice(0, 20).map((p) => ({
                name:          String(p && p.name || '').slice(0, 40),
                // 0 means "no cap"; otherwise at least a minute, at most three hours.
                totalSec:      Number(p && p.totalSec) === 0 ? 0 : snap5(p && p.totalSec, 60, 10800, 1800),
                activeSec:     snap5(p && p.activeSec,      5, 3600, 30),
                activeRestSec: snap5(p && p.activeRestSec,  0, 3600, 15),
                fullRestSec:   snap5(p && p.fullRestSec,    0, 3600, 60),
                exercises:     Math.min(30, Math.max(1, Math.round(Number(p && p.exercises) || 4))),
            }));
        }

        // Trainer payment collection handles (ATH Móvil, Venmo, PayPal)
        if (req.body.paymentHandles && req.user.role === 'trainer') {
            const ph = req.body.paymentHandles;
            if (ph.athMovil !== undefined) updates['paymentHandles.athMovil'] = ph.athMovil.trim();
            if (ph.athMovilBusiness !== undefined) updates['paymentHandles.athMovilBusiness'] = ph.athMovilBusiness.trim();
            if (ph.athMovilPhone !== undefined) updates['paymentHandles.athMovilPhone'] = ph.athMovilPhone.trim();
            if (ph.venmo    !== undefined) updates['paymentHandles.venmo']    = ph.venmo.replace('@', '').trim();
            if (ph.paypal   !== undefined) updates['paymentHandles.paypal']   = ph.paypal.trim();
        }
        const user = await User.findByIdAndUpdate(req.user.id, updates, { new: true })
            .select('-password -resetPasswordToken -resetPasswordExpires');

        // Notify trainer when a client updates their muscle restrictions
        if (req.body.injuredMuscles !== undefined && req.user.role === 'client') {
            const flagged = Object.entries(req.body.injuredMuscles || {}).filter(([, v]) => v);
            const flagCount = flagged.length;
            const clientName = `${user.name || ''}${user.lastName ? ' ' + user.lastName : ''}`.trim() || user.email;
            await createNotification({
                clientId: user._id,
                clientName,
                type: 'muscle_restriction',
                title: `${clientName} actualizó sus restricciones`,
                message: flagCount > 0
                    ? `${flagCount} grupo${flagCount > 1 ? 's' : ''} muscular${flagCount > 1 ? 'es' : ''} con restricción.`
                    : 'Restricciones eliminadas.',
                data: { injuredMuscles: req.body.injuredMuscles }
            });
        }

        res.json(user);
    } catch (error) {
        console.error('Error updating profile:', error);
        res.status(500).json({ message: 'Error updating profile' });
    }
});

// Profile picture upload — dedicated Cloudinary endpoint
// Keeps binary upload separate from the JSON settings route
app.post('/api/me/profile-picture', authenticateToken, photoUpload.single('photo'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ message: 'No se recibió ninguna imagen.' });

        // Deterministic public_id per user — re-uploading replaces the old photo, never accumulates
        const result = await uploadToCloudinary(req.file.buffer, {
            folder:      'fitbysuarez/profile-pictures',
            public_id:   `user_${req.user.id}`,
            overwrite:   true,
            invalidate:  true,   // bust CDN cache so the new photo appears immediately
            transformation: [{ quality: 'auto', fetch_format: 'auto', width: 400, height: 400, crop: 'fill', gravity: 'face' }]
        });

        await User.findByIdAndUpdate(req.user.id, { profilePicture: result.secure_url });
        res.json({ profilePicture: result.secure_url });
    } catch (e) {
        console.error('Error uploading profile picture:', e.message);
        res.status(500).json({ message: 'Error subiendo foto de perfil.' });
    }
});

// ==========================================================================
// --- PROTECTED: Clients (Trainer only) ---
// ==========================================================================

// Sensitive fields never sent to the browser — not even as hashed values
const CLIENT_SAFE_SELECT = '-password -resetPasswordToken -resetPasswordExpires -inviteToken -inviteExpires';

// Get all trainers (superadmin only)
/**
 * GET /api/health/ip — what IP does this server actually see?
 *
 * Railway puts a proxy in front of the app. Express only believes the proxy's
 * X-Forwarded-For header if `trust proxy` is set, and this app has never set it, so
 * `req.ip` is the address of whatever opened the TCP connection — in front of a proxy,
 * the PROXY, identical for every visitor on earth.
 *
 * That matters because express-rate-limit keys on `req.ip` by default. If every request
 * carries the same IP, the login limiter's "10 attempts per 15 minutes" is not per person,
 * it is TEN FOR THE WHOLE PLATFORM: a few bad attempts anywhere lock out every client.
 *
 * Superadmin only. It reports request headers, which is not something to hand to the public.
 * Read-only; it changes nothing.
 */
// Which address Express picks for a given hop count, by the same rule proxy-addr
// uses: the candidates are the socket address followed by X-Forwarded-For read
// right-to-left, the first `hops` of them are trusted, and the next one along is the
// answer (or the furthest one if the chain is shorter than that).
const pickForwardedIp = (socketAddr, xffHeader, hops) => {
    const chain = String(xffHeader || '').split(',').map((v) => v.trim()).filter(Boolean);
    const candidates = [socketAddr, ...chain.reverse()];
    return candidates[Math.min(hops, candidates.length - 1)] || null;
};

app.get('/api/health/ip', authenticateToken, requireSuperadmin, (req, res) => {
    const trust      = req.app.get('trust proxy');
    const socketAddr = req.socket?.remoteAddress || null;
    const xff        = req.headers['x-forwarded-for'] || null;
    const realIp     = req.headers['x-real-ip'] || null;
    const behindProxy = !!xff;
    const hops = Array.isArray(trust) ? null : Number(trust) || 0;

    // The limiters that do NOT set their own keyGenerator bucket by this value.
    const rateLimitKey = req.ip;
    const sharedBucket = behindProxy && rateLimitKey === socketAddr;

    const chainLength = String(xff || '').split(',').filter((v) => v.trim()).length;

    // Could a visitor pick their own bucket? Prepend a fake entry to this very
    // request's chain — exactly what a forged header looks like — and re-run the
    // pick. If the answer does not move, the forgery is being ignored. This runs on
    // every call, so a change in Railway's topology shows up here instead of
    // quietly reopening the hole.
    const FAKE = '203.0.113.7';                       // TEST-NET-3, never a real client
    const spoofedKey = hops === null ? null
        : pickForwardedIp(socketAddr, xff ? `${FAKE}, ${xff}` : FAKE, hops);
    const spoofable = spoofedKey === FAKE;

    // Railway's edge sets x-real-ip from the connection it actually accepted, which
    // is an independent read on who the visitor is. The two agreeing is the signal
    // that the hop count is right; disagreeing is the signal that it drifted.
    const agreesWithRealIp = !realIp || !rateLimitKey ? null
        : String(rateLimitKey).replace(/^::ffff:/, '') === String(realIp).replace(/^::ffff:/, '');

    let verdict;
    if (!behindProxy && !hops) {
        verdict = 'No proxy header on this request and no hops trusted — req.ip is the real caller. Nothing to fix (this is what you see locally).';
    } else if (!behindProxy) {
        // Harmless on a laptop, a hole on the live server: with hops trusted and
        // nothing actually forwarding, the only X-Forwarded-For that can appear is
        // one the CLIENT wrote.
        verdict = `Trust proxy is ${hops} but this request carried no X-Forwarded-For. Expected when you run the server directly; on the live server it would mean a forged header picks the bucket, so check why the proxy stopped forwarding.`;
    } else if (sharedBucket) {
        verdict = `BEHIND A PROXY AND NOT TRUSTING IT: every visitor shares one rate-limit bucket, so the login limiter applies to everyone at once. This chain has ${chainLength} forwarded hop(s) — set trust proxy to that number.`;
    } else if (spoofable) {
        verdict = `TRUSTING TOO MANY HOPS: trust proxy is ${hops} but the chain only carries ${chainLength}, so a visitor could put any address in X-Forwarded-For and pick their own rate-limit bucket. Lower it to ${chainLength}.`;
    } else if (agreesWithRealIp === false) {
        verdict = `Behind a proxy and not spoofable, BUT req.ip (${rateLimitKey}) does not match x-real-ip (${realIp}) — the proxy chain probably changed. Re-check the hop count.`;
    } else {
        verdict = `Behind a proxy and trusting exactly ${hops} hop(s): req.ip is the visitor, the rate limiters count per person, and a forged X-Forwarded-For is ignored. Correct.`;
    }

    res.json({
        // First, so "did my deploy land?" is answered before anything else: match
        // `commit` against the SHA you pushed.
        build: { ...BUILD, running: sinceBoot() },
        trustProxySetting: trust,
        reqIp: req.ip,
        reqIps: req.ips,                       // populated only when trust proxy is on
        socketRemoteAddress: socketAddr,
        headers: {
            'x-forwarded-for': xff,
            'x-real-ip': realIp,
            'x-forwarded-proto': req.headers['x-forwarded-proto'] || null,
        },
        rateLimitKey,
        behindProxy,
        forwardedHops: chainLength,
        spoofable,                             // true = a visitor could choose their own bucket
        agreesWithRealIp,
        verdict,
    });
});

app.get('/api/trainers', authenticateToken, requireSuperadmin, async (req, res) => {
    try {
        const trainers = await User.find({ role: 'trainer', isDeleted: { $ne: true } })
            .select('_id name lastName email createdAt isActive')
            .sort({ createdAt: -1 });

        // For each trainer, get the count of their clients
        const trainersWithClientCount = await Promise.all(trainers.map(async (trainer) => {
            const clientCount = await User.countDocuments({
                role: 'client',
                trainerId: trainer._id,
                isDeleted: { $ne: true }
            });
            return {
                ...trainer.toObject(),
                clientCount
            };
        }));

        res.json(trainersWithClientCount);
    } catch (error) {
        console.error('Error fetching trainers:', error);
        res.status(500).json({ message: 'Error fetching trainers' });
    }
});

/**
 * PATCH /api/trainers/:id/active — activate or deactivate a trainer.
 *
 * Deliberately NOT reusing PUT /api/clients/:id, even though that route already
 * accepts `isActive`. Its guard is canTouchClient(), which returns true when the
 * target has no `trainerId` — true of every trainer record — so routing trainer
 * updates through it would let any trainer flip any other trainer's status. This
 * route is superadmin-only and refuses to touch anything that is not a trainer.
 *
 * What deactivating does today: the trainer shows as Inactivo in the list, can be
 * filtered out, and cannot be called in a live session (resolveCallTarget returns
 * TARGET_INACTIVE). It does NOT block login — see the note in TECHNICAL.md § 33.
 * Their clients keep their `trainerId`; nothing cascades.
 */
app.patch('/api/trainers/:id/active', authenticateToken, requireSuperadmin, async (req, res) => {
    try {
        const { id } = req.params;
        if (typeof req.body.isActive !== 'boolean') {
            return res.status(400).json({ message: 'isActive debe ser true o false.' });
        }
        // Locking yourself out of your own platform should take more than a
        // mis-click on your own row.
        if (String(req.user.id) === String(id)) {
            return res.status(400).json({ message: 'No puedes desactivar tu propia cuenta.' });
        }
        const trainer = await User.findOne({ _id: id, role: 'trainer', isDeleted: { $ne: true } });
        if (!trainer) return res.status(404).json({ message: 'Entrenador no encontrado.' });

        trainer.isActive = req.body.isActive;
        await trainer.save();
        res.json({
            _id: trainer._id, name: trainer.name, lastName: trainer.lastName,
            email: trainer.email, isActive: trainer.isActive,
        });
    } catch (e) {
        console.error('Error updating trainer status:', e);
        res.status(500).json({ message: 'Error actualizando el estado del entrenador.' });
    }
});

app.get('/api/clients', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        let query = { role: 'client', isDeleted: { $ne: true } };

        // Superadmin sees every client. A plain trainer sees the ones assigned to them
        // PLUS any legacy client with no trainerId recorded — filtering on trainerId
        // alone hid every client created before the field existed.
        if (await isSuperadmin(req)) {
            // Superadmin may scope the list to one trainer: /api/clients?trainerId=…
            if (req.query.trainerId) query.trainerId = req.query.trainerId;
        } else {
            query.$or = [
                { trainerId: req.user.id },
                { trainerId: null },
                { trainerId: { $exists: false } },
            ];
        }

        let clients = await User.find(query)
            .select(CLIENT_SAFE_SELECT)
            .sort({ createdAt: -1 });

        // A superadmin's list spans every trainer, so each client carries the name of
        // the trainer who owns it (one extra query, not one per client). Normal
        // trainers get the payload unchanged.
        if (await isSuperadmin(req)) {
            const ids = [...new Set(clients.map(c => String(c.trainerId)).filter(id => id && id !== 'null'))];
            const trainers = await User.find({ _id: { $in: ids } }).select('name lastName');
            const nameById = Object.fromEntries(
                trainers.map(t => [String(t._id), `${t.name || ''} ${t.lastName || ''}`.trim()])
            );
            clients = clients.map(c => ({ ...c.toObject(), trainerName: nameById[String(c.trainerId)] || '' }));
        }
        res.json(clients);
    } catch (error) { res.status(500).json({ message: 'Error fetching clients' }); }
});

// Option B: Create account with invite token — no plaintext password ever leaves the server
// Trainers can create clients; superadmin can create trainers or clients
app.post('/api/clients', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const { sendInvite, role: requestedRole, trainerId: specifiedTrainerId, ...accountData } = req.body;
        // Before the duplicate check, so "Alex@Gmail.com" and "alex@gmail.com" are the
        // same account rather than two, and so the stored value is the one login reads.
        accountData.email = normEmail(accountData.email);

        const existing = await User.findOne({ email: accountData.email });
        if (existing) return res.status(400).json({ message: 'El email ya existe' });

        // Only a superadmin may create another TRAINER; everyone else creates clients.
        const superadmin = await isSuperadmin(req);
        const accountRole = (superadmin && requestedRole === 'trainer') ? 'trainer' : 'client';

        // Ownership of a new client defaults to whoever created it. A superadmin may
        // hand it to a different trainer by passing trainerId explicitly — but never
        // REQUIRE that, because the superadmin is also a working trainer with their
        // own roster and the common case is "this one is mine".
        let trainerId = null;
        if (accountRole === 'client') {
            trainerId = (superadmin && specifiedTrainerId) ? specifiedTrainerId : req.user.id;
        }

        // Generate a secure one-time invite token (7-day expiry)
        const rawToken = crypto.randomBytes(32).toString('hex');
        const hashedToken = crypto.createHash('sha256').update(rawToken).digest('hex');
        const inviteExpires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

        // Account gets a random placeholder password — they set their own via the invite link
        const placeholderPassword = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);

        const newAccount = new User({
            ...accountData,
            password: placeholderPassword,
            isFirstLogin: true,
            role: accountRole,
            trainerId: trainerId,
            inviteToken: hashedToken,
            inviteExpires
        });
        await newAccount.save();

        // Create notification (for clients, notify their trainer; for trainers, notify superadmin)
        const accountFullName = `${accountData.name} ${accountData.lastName || ''}`.trim();
        if (accountRole === 'client' && trainerId) {
            await createNotification({
                clientId: newAccount._id,
                clientName: accountFullName,
                type: 'client_created',
                title: 'fue añadido como cliente',
                message: `${accountData.email}${accountData.program && accountData.program !== 'Sin Asignar' ? ` · Programa: ${accountData.program}` : ''}`
            });
        }

        // Send invite email automatically if requested (default: true)
        if (sendInvite !== false) {
            const inviteLink = `${APP_URL}/?invite=${rawToken}`;
            const accountType = accountRole === 'trainer' ? 'entrenador' : 'cliente';
            const mailOptions = {
                from: 'FitBySuárez <noreply@fitbysuarez.com>',
                to: accountData.email,
                subject: 'Tu acceso a FitBySuárez — Activa tu cuenta',
                html: `
                    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background: #0a0a0a; color: #f5f5f5;">
                        <div style="text-align: center; margin-bottom: 30px; padding: 20px 0; border-bottom: 1px solid #FFDB8930;">
                            <h1 style="color: #FFDB89; margin: 0; font-size: 28px; letter-spacing: 2px;">FitBySuárez</h1>
                        </div>
                        <div style="background: #1c1c1e; border: 1px solid #FFDB8930; border-radius: 12px; padding: 30px;">
                            <h2 style="color: #FFDB89; margin-top: 0;">¡Hola, ${accountData.name}!</h2>
                            <p style="color: #ccc; line-height: 1.7;">Has sido ${accountRole === 'trainer' ? 'designado como entrenador' : 'añadido como cliente'} en <strong style="color: #FFDB89;">FitBySuárez</strong>. Haz clic en el botón de abajo para activar tu cuenta y crear tu contraseña personal.</p>
                            <div style="text-align: center; margin: 30px 0;">
                                <a href="${inviteLink}" style="display: inline-block; background: #FFDB89; color: #030303; padding: 16px 36px; text-decoration: none; border-radius: 10px; font-weight: 900; font-size: 16px; letter-spacing: 0.5px;">Activar mi cuenta</a>
                            </div>
                            <p style="color: #888; font-size: 13px; line-height: 1.6;">O copia y pega este enlace en tu navegador:</p>
                            <p style="color: #FFDB89; word-break: break-all; font-size: 12px; background: #111; padding: 12px; border-radius: 8px;">${inviteLink}</p>
                            <div style="margin-top: 25px; padding-top: 20px; border-top: 1px solid #FFDB8920;">
                                <p style="color: #ef4444; font-size: 13px; margin: 0;"><strong>Este enlace expira en 7 días.</strong></p>
                            </div>
                        </div>
                        <div style="text-align: center; margin-top: 25px; color: #555; font-size: 12px;">
                            <p>Si no esperabas este correo, puedes ignorarlo con seguridad.</p>
                            <p>FitBySuárez — Entrenamiento de alto rendimiento</p>
                        </div>
                    </div>
                `
            };
            try {
                await sendEmail(mailOptions);
                return res.json({ ...newAccount.toObject(), _inviteLink: inviteLink });
            } catch (emailErr) {
                // Don't fail the whole request — account was created, creator can resend later
                console.error('Failed to send invite email:', emailErr.message);
                return res.json({ ...newAccount.toObject(), _emailFailed: true, _inviteLink: inviteLink });
            }
        }

        res.json(newAccount.toObject());
    } catch (error) {
        console.error('Error creating client:', error);
        res.status(500).json({ message: 'Error creating client' });
    }
});

// Reassign a client to a different trainer. Superadmin-only: a trainer must not
// be able to take a client from — or dump one on — a colleague. `trainerId` is
// deliberately absent from the PUT /api/clients/:id allowlist so ownership can
// only ever change through this route.
app.put('/api/clients/:id/trainer', authenticateToken, requireSuperadmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { trainerId } = req.body;

        const client = await User.findById(id).select('name lastName role trainerId');
        if (!client || client.role !== 'client') {
            return res.status(404).json({ message: 'Cliente no encontrado.' });
        }

        // Empty/null unassigns. Any other value must be a real, active trainer —
        // otherwise the client would be orphaned into a state where every trainer
        // can see them (unowned clients are treated as shared).
        let newTrainer = null;
        if (trainerId) {
            newTrainer = await User.findById(trainerId).select('name lastName email role isDeleted');
            if (!newTrainer || newTrainer.role !== 'trainer' || newTrainer.isDeleted) {
                return res.status(400).json({ message: 'Ese entrenador no existe.' });
            }
        }

        const previousId = client.trainerId;
        await User.findByIdAndUpdate(id, { trainerId: newTrainer ? newTrainer._id : null });

        // Move the client's program-sourced days with them? No — workouts belong to
        // the client, not the trainer, so they stay put. Only ownership changes.
        const clientName = `${client.name || ''} ${client.lastName || ''}`.trim();
        if (newTrainer) {
            await createNotification({
                clientId: client._id,
                clientName,
                type: 'client_created',
                title: 'fue asignado a tu lista',
                message: `${clientName} ahora es tu cliente.`,
                data: { reassignedFrom: previousId ? String(previousId) : null },
            });
        }

        res.json({
            message: newTrainer ? `Cliente movido a ${`${newTrainer.name || ''} ${newTrainer.lastName || ''}`.trim()}.` : 'Cliente sin entrenador asignado.',
            trainerId: newTrainer ? newTrainer._id : null,
        });
    } catch (error) {
        console.error('Error reassigning client:', error);
        res.status(500).json({ message: 'Error reasignando el cliente.' });
    }
});

app.put('/api/clients/:id', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const { id } = req.params;

        const prevClient = await User.findById(id);
        if (!prevClient) {
            return res.status(404).json({ message: 'Client not found' });
        }

        // ── This route is for CLIENTS ────────────────────────────────────────
        // canTouchClient() below returns true whenever the target has no
        // `trainerId` — which is true of every TRAINER record. Without this
        // check, any trainer could edit any other trainer through here: not only
        // `isActive`, but `email`, which together with password reset is an
        // account-takeover path. Verified before the fix: a plain trainer
        // deactivated the superadmin with a single PUT and got a 200 back.
        //
        // Self-edits stay allowed. The UI already sends those to /api/me, but
        // refusing them here would be a behaviour change for no security gain.
        // Trainer status now has its own superadmin-only route:
        // PATCH /api/trainers/:id/active.
        if (prevClient.role !== 'client' && String(prevClient._id) !== String(req.user.id)) {
            return res.status(403).json({ message: 'Esta ruta es solo para clientes.' });
        }

        // Trainers may only update their own clients. Uses canTouchClient rather than
        // a role-string check: the superadmin's role IS 'trainer', so comparing the
        // string alone would 403 them out of every other trainer's client.
        if (!(await canTouchClient(req, id))) {
            return res.status(403).json({ message: 'You can only manage your own clients' });
        }

        // C-2: Explicit allowlist — prevents role escalation and token overwrites
        const ALLOWED = ['name','lastName','email','program','group','type','dueDate','isActive',
                         'location','timezone','unitSystem','phone','height','weight','birthday',
                         'gender','thr','mahr','restingHr','emailPreferences',
                         'profilePicture','equipment','equipmentCheckOn','macroSettings','waterGoal','injuredMuscles','dietaryPreferences',
                         'nickname','goals','activityLevel','onboardedAt'];
        const updates = {};
        for (const key of ALLOWED) {
            if (req.body[key] !== undefined) updates[key] = req.body[key];
        }
        // `email` is in ALLOWED, so an edit can lock a client out exactly the way a
        // bad create could. Same normalisation, same reason.
        if (updates.email !== undefined) updates.email = normEmail(updates.email);
        const updatedClient = await User.findByIdAndUpdate(id, updates, { new: true })
            .select(CLIENT_SAFE_SELECT);
        // The auth gate caches a client's active flag for a few seconds; (de)activating
        // must take effect now, not after the cache expires.
        if (updates.isActive !== undefined) clearAccountGateCache(id);

        // Notify trainer if program was assigned or changed
        if (updates.program && updates.program !== 'Sin Asignar' &&
            updates.program !== prevClient?.program) {
            const clientFullName = `${updatedClient.name} ${updatedClient.lastName || ''}`.trim();
            await createNotification({
                clientId: updatedClient._id,
                clientName: clientFullName,
                type: 'program_assigned',
                title: 'fue asignado a un programa',
                message: `Programa: ${updates.program}`
            });
        }

        res.json(updatedClient);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Resend (or generate fresh) invite link for an existing client
app.post('/api/clients/:id/resend-invite', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const client = await User.findById(req.params.id);
        if (!client) return res.status(404).json({ message: 'Cliente no encontrado' });
        if (client.role !== 'client') return res.status(400).json({ message: 'Solo aplica para clientes' });

        // Generate a fresh 7-day token
        const rawToken = crypto.randomBytes(32).toString('hex');
        const hashedToken = crypto.createHash('sha256').update(rawToken).digest('hex');
        client.inviteToken = hashedToken;
        client.inviteExpires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
        await client.save();

        const inviteLink = `${APP_URL}/?invite=${rawToken}`;

        // Try to send by email; always return the raw link so the trainer has a fallback
        try {
            await sendEmail({
                from: 'FitBySuárez <noreply@fitbysuarez.com>',
                to: client.email,
                subject: 'Tu acceso a FitBySuárez — Activa tu cuenta',
                html: `
                    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background: #0a0a0a; color: #f5f5f5;">
                        <div style="text-align: center; margin-bottom: 30px; padding: 20px 0; border-bottom: 1px solid #FFDB8930;">
                            <h1 style="color: #FFDB89; margin: 0; font-size: 28px; letter-spacing: 2px;">FitBySuárez</h1>
                        </div>
                        <div style="background: #1c1c1e; border: 1px solid #FFDB8930; border-radius: 12px; padding: 30px;">
                            <h2 style="color: #FFDB89; margin-top: 0;">¡Hola, ${client.name}!</h2>
                            <p style="color: #ccc; line-height: 1.7;">Tu entrenador te ha enviado un nuevo enlace para activar tu cuenta en <strong style="color: #FFDB89;">FitBySuárez</strong>.</p>
                            <div style="text-align: center; margin: 30px 0;">
                                <a href="${inviteLink}" style="display: inline-block; background: #FFDB89; color: #030303; padding: 16px 36px; text-decoration: none; border-radius: 10px; font-weight: 900; font-size: 16px; letter-spacing: 0.5px;">Activar mi cuenta</a>
                            </div>
                            <p style="color: #888; font-size: 13px;">O copia este enlace en tu navegador:</p>
                            <p style="color: #FFDB89; word-break: break-all; font-size: 12px; background: #111; padding: 12px; border-radius: 8px;">${inviteLink}</p>
                            <p style="color: #ef4444; font-size: 13px; margin-top: 20px;"><strong>Este enlace expira en 7 días.</strong></p>
                        </div>
                    </div>`
            });
            return res.json({ success: true, emailSent: true, inviteLink });
        } catch (emailErr) {
            console.error('Resend email failed:', emailErr.message);
            return res.json({ success: true, emailSent: false, inviteLink });
        }
    } catch (e) {
        console.error('Resend invite error:', e);
        res.status(500).json({ message: 'Error al reenviar invitación' });
    }
});

app.delete('/api/clients/:id', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const { id } = req.params;
        const client = await User.findById(id);
        if(!client) return res.status(404).json({ message: "Client not found" });

        // Authorization check: trainers can only delete their own clients
        if (req.user.role === 'trainer' && String(client.trainerId) !== String(req.user.id)) {
            return res.status(403).json({ message: 'You can only manage your own clients' });
        }

        const deleted = await User.findByIdAndUpdate(id, { isDeleted: true });
        res.json({ message: "Client deleted successfully" });
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: e.message });
    }
});

// ==========================================================================
// --- PROTECTED: Library (Any authenticated user can read, trainer can write) ---
// ==========================================================================

// May the caller modify this library exercise? Creator or superadmin. Everyone
// can READ and USE every exercise — this gates writes only.
const canTouchExercise = async (req, exercise) => {
    if (!exercise) return false;
    if (await isSuperadmin(req)) return true;
    return String(exercise.trainerId || '') === String(req.user.id);
};

app.get('/api/library', authenticateToken, async (req, res) => {
    // The whole library is the point here (it feeds the exercise picker), so no
    // limit — but .lean() skips Mongoose hydration on a few hundred documents.
    try { const exercises = await Exercise.find().sort({ name: 1 }).lean(); res.json(exercises); }
    catch (error) { res.status(500).json({ message: 'Error fetching library' }); }
});

// The library is SHARED: every trainer reads it and may add new exercises (the
// "save video to library" flow depends on that). Only the superadmin may change
// an entry that already exists.
//
// This matters because the route is an UPSERT matched on name: without the guard
// below, a trainer assigning a video to "Incline Dumbbell Press" would overwrite
// that exercise's curated tags with category:['General']. So for a non-superadmin
// an existing name is returned untouched rather than overwritten — create-only.
app.post('/api/library', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const { name, videoUrl, category, muscleGroupId, origin, insertion, pushPull } = req.body;
        if (!name || !String(name).trim()) return res.status(400).json({ message: 'Nombre requerido.' });
        // H-3: Escape regex metacharacters to prevent ReDoS
        const safeName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const nameFilter = { name: { $regex: new RegExp(`^${safeName}$`, 'i') } };

        const existing = await Exercise.findOne(nameFilter);
        if (existing && !(await canTouchExercise(req, existing))) {
            // Someone else's exercise. This route is an upsert, so without this
            // guard a trainer saving a video would silently overwrite another
            // trainer's entry (wiping its tags). Hand it back untouched instead —
            // they can still USE it, they just can't change it.
            return res.json({ ...existing.toObject(), _notModified: true });
        }

        const fields = { name, videoUrl, category, muscleGroupId: muscleGroupId || '', origin: origin || '', insertion: insertion || '', pushPull: pushPull || '', lastUpdated: Date.now() };
        // Stamp ownership only when creating — never reassign an existing exercise.
        if (!existing) fields.trainerId = req.user.id;

        const exercise = await Exercise.findOneAndUpdate(nameFilter, fields, { new: true, upsert: true });
        res.json(exercise);
    } catch (error) { res.status(500).json({ message: 'Error saving exercise' }); }
});

app.put('/api/library/:id', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const { name, videoUrl, category, muscleGroupId, origin, insertion, pushPull } = req.body;
        const current = await Exercise.findById(req.params.id);
        if (!current) return res.status(404).json({ message: 'Exercise not found' });
        if (!(await canTouchExercise(req, current))) {
            return res.status(403).json({ message: 'Este ejercicio lo creó otro entrenador. Puedes usarlo, pero no editarlo.' });
        }
        const exercise = await Exercise.findByIdAndUpdate(
            req.params.id,
            { name, videoUrl, category, muscleGroupId: muscleGroupId || '', origin: origin || '', insertion: insertion || '', pushPull: pushPull || '', lastUpdated: Date.now() },
            { new: true }
        );
        res.json(exercise);
    } catch (error) { res.status(500).json({ message: 'Error updating exercise' }); }
});

app.delete('/api/library/:id', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const current = await Exercise.findById(req.params.id);
        if (!current) return res.status(404).json({ message: 'Exercise not found' });
        if (!(await canTouchExercise(req, current))) {
            return res.status(403).json({ message: 'Este ejercicio lo creó otro entrenador. Puedes usarlo, pero no borrarlo.' });
        }
        await Exercise.findByIdAndDelete(req.params.id);
        res.json({ message: 'Exercise deleted' });
    } catch (error) { res.status(500).json({ message: 'Error deleting exercise' }); }
});

// ==========================================================================
// --- PROTECTED: Logs (Authenticated users) ---
// ==========================================================================

app.post('/api/log', authenticateToken, async (req, res) => {
    try {
        const { clientId, date, programName, exerciseName, completed } = req.body;
        let log = await WorkoutLog.findOne({ clientId, date });
        if (!log) log = new WorkoutLog({ clientId, date, programName, exercises: [] });
        const exIndex = log.exercises.findIndex(e => e.name === exerciseName);
        if (exIndex > -1) log.exercises[exIndex].completed = completed;
        else log.exercises.push({ name: exerciseName, completed });
        await log.save();
        res.json(log);
    } catch (e) { res.status(500).json({ message: 'Log Error' }); }
});

// C-3: Ownership guard — clients can only access their own data; trainers pass through


app.get('/api/log/:clientId', authenticateToken, async (req, res) => {
    if (!assertOwnership(req, res, req.params.clientId)) return;
    if (!(await canTouchClient(req, req.params.clientId))) {
        return res.status(403).json({ message: 'Forbidden: This client is not under your management' });
    }
    // Grows with every session logged, so cap it — newest first, since that is
    // what any caller actually wants to show.
    try {
        const logs = await WorkoutLog.find({ clientId: req.params.clientId })
            .sort({ date: -1 }).limit(500).lean();
        res.json(logs);
    }
    catch (e) { res.status(500).json({ message: 'Error fetching logs' }); }
});

// ==========================================================================
// --- PROTECTED: Client-Specific Workouts ---
// ==========================================================================

/**
 * POST /api/client-workouts — create or replace a day's PRESCRIPTION.
 *
 * Trainer-only. The PATCH route below goes to real lengths to stop a client
 * rewriting what they were prescribed (it merges only results/rpe/isComplete off
 * the incoming array), but this route was left on `authenticateToken` alone —
 * and `assertOwnership` passes any client acting on their own id. So a client
 * could POST their own date and replace the title and every exercise.
 *
 * Verified before the fix: a client POSTed over a trainer-written day and got a
 * 200 with their own content stored. Every real caller is a trainer flow (the
 * program push, the day editor, copy/paste, and the mobile client-detail screen),
 * so nothing legitimate loses access.
 */
app.post('/api/client-workouts', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    if (!assertOwnership(req, res, req.body.clientId)) return;
    try {
        const {
            clientId, date, title, isRest, restType,
            warmup, warmupVideoUrl, warmupItems,
            exercises, alternative,
            cooldown, cooldownVideoUrl, cooldownItems,
            sourceProgramId, sourceWeek, sourceDayNum,
            slot,
        } = req.body;

        // ── slot: 'alternative' — write ONLY the second block ────────────────
        // Assigning a second program over dates the client already has must not
        // disturb the first one. The default path below rebuilds the whole day
        // from the body (`exercises || []`, `title || ''`), so reusing it with a
        // partial payload would blank the main block — which is exactly how the
        // overwrite this feature exists to prevent happens in the first place.
        // A separate branch is the only way to be sure the main block is untouched.
        if (slot === 'alternative') {
            const altSet = {
                'alternative.label':     (title || '').toString(),
                'alternative.exercises': Array.isArray(exercises) ? exercises : [],
                updatedAt: Date.now(),
            };
            if (sourceProgramId) {
                altSet['alternative.sourceProgramId'] = sourceProgramId;
                altSet['alternative.sourceWeek']      = sourceWeek ?? null;
                altSet['alternative.sourceDayNum']    = sourceDayNum ?? null;
                altSet['alternative.manualEdit']      = false;
            } else if (req.user.role !== 'client') {
                altSet['alternative.manualEdit'] = true;
            }
            // upsert: the alternative may land on a date that has no day yet — the
            // two programs need not cover exactly the same calendar days.
            const saved = await ClientWorkout.findOneAndUpdate(
                { clientId, date }, { $set: altSet }, { new: true, upsert: true }
            );
            return res.json(saved);
        }

        const update = {
            title:            title || '',
            isRest:           !!isRest,
            restType:         restType         || '',
            warmup:           warmup            || '',
            warmupVideoUrl:   warmupVideoUrl    || '',
            warmupItems:      warmupItems       || [],
            exercises:        exercises         || [],
            cooldown:         cooldown          || '',
            cooldownVideoUrl: cooldownVideoUrl  || '',
            cooldownItems:    cooldownItems     || [],
            updatedAt:        Date.now(),
        };
        // The alternative block is optional, and OMITTING it must not erase one
        // that already exists — every caller that predates this field (program
        // push, the mobile day editor, the copy/paste paths) sends no
        // `alternative` at all, and they are not trying to delete it. Sending an
        // explicit empty exercises array is how you remove it.
        if (alternative !== undefined) {
            update.alternative = {
                label:     (alternative?.label || '').toString().trim(),
                exercises: Array.isArray(alternative?.exercises) ? alternative.exercises : [],
            };
        }
        if (sourceProgramId) {
            // This day comes from a program push — record provenance for re-sync.
            update.sourceProgramId = sourceProgramId;
            update.sourceWeek      = sourceWeek ?? null;
            update.sourceDayNum    = sourceDayNum ?? null;
            update.manualEdit      = false;
        } else if (req.user.role !== 'client') {
            // A trainer hand-saving a day in the calendar — protect it so a later
            // program re-sync won't overwrite the customization. (Provenance, if
            // any, is left intact so the day still belongs to its program.)
            update.manualEdit = true;
        }
        const workout = await ClientWorkout.findOneAndUpdate(
            { clientId, date },
            update,
            { new: true, upsert: true }
        );

        // Create notification if a CLIENT completed/saved their workout
        if (req.user.role === 'client') {
            const client = await User.findById(clientId);
            if (client) {
                await createNotification({
                    clientId: client._id,
                    clientName: `${client.name} ${client.lastName || ''}`.trim(),
                    type: 'workout_completed',
                    title: `completo su entrenamiento`,
                    message: `Rutina "${title || 'Workout'}" para ${date}`,
                    data: { date, title, exerciseCount: exercises?.length || 0 }
                });
            }
        }

        res.json(workout);
    } catch (error) {
        console.error('Error saving workout:', error);
        res.status(500).json({ message: 'Error saving workout', error });
    }
});

app.get('/api/client-workouts/:clientId/:date', authenticateToken, async (req, res) => {
    if (!assertOwnership(req, res, req.params.clientId)) return;
    try {
        const { clientId, date } = req.params;
        const workout = await ClientWorkout.findOne({ clientId, date });
        if (!workout) {
            return res.status(404).json({ message: 'No workout found for this date' });
        }
        res.json(workout);
    } catch (error) {
        console.error('Error fetching workout:', error);
        res.status(500).json({ message: 'Error fetching workout', error });
    }
});

/**
 * GET /api/client-workouts/:clientId — a client's workout history.
 *
 * This is the most-called endpoint in the mobile app (the Inicio tab refetches it
 * on every focus), and it used to return EVERY workout ever, hydrated, with the
 * full `exercises` array in each document. One document per client per day means
 * the response grows forever: a client two years in was pulling ~730 fat docs to
 * render one day's card.
 *
 * Three bounds, none of which change what an existing caller sees by default:
 *
 *   ?from= / ?to=   a date window. `from` defaults to 400 days ago — the furthest
 *                   back any current screen looks (the streak walks cap at 400).
 *                   There is NO default `to`: programs are assigned ahead, so the
 *                   future must stay visible. Pass ?from=1970-01-01 for everything.
 *   ?limit=         hard backstop, default and max 1000. No request can be unbounded.
 *   ?fields=summary drops the heavy `exercises` array and returns `exerciseCount`
 *                   instead. Opt-in, because the trainer's calendar and the client
 *                   detail editor genuinely need the full documents.
 *
 * `.lean()` throughout: these are read-only JSON responses, so paying for Mongoose
 * document hydration buys nothing.
 */
const WORKOUT_WINDOW_DAYS = 400;
app.get('/api/client-workouts/:clientId', authenticateToken, async (req, res) => {
    if (!assertOwnership(req, res, req.params.clientId)) return;
    try {
        const { clientId } = req.params;
        const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

        const defaultFrom = new Date(Date.now() - WORKOUT_WINDOW_DAYS * 864e5)
            .toISOString().slice(0, 10);
        const from = isDate(req.query.from) ? req.query.from : defaultFrom;
        const to   = isDate(req.query.to)   ? req.query.to   : null;

        const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 1000));

        // Dates are stored as 'YYYY-MM-DD' strings, which sort lexicographically the
        // same way they sort chronologically — so a plain $gte/$lte range works and
        // uses the { clientId, date } index.
        const query = { clientId, date: { $gte: from, ...(to ? { $lte: to } : {}) } };

        if (req.query.fields === 'summary') {
            const workouts = await ClientWorkout.aggregate([
                { $match: { clientId: new mongoose.Types.ObjectId(String(clientId)), date: query.date } },
                { $sort: { date: 1 } },
                { $limit: limit },
                { $project: {
                    date: 1, title: 1, isRest: 1, restType: 1, isComplete: 1,
                    isMissed: 1, mood: 1, rpe: 1, sourceProgramId: 1, chosenBlock: 1,
                    exerciseCount: { $size: { $ifNull: ['$exercises', []] } },
                    // The day's SECOND routine, if the trainer assigned one. Summary
                    // consumers show a count and a label, never the exercises — so
                    // they get the same two fields here rather than the whole block.
                    altLabel: '$alternative.label',
                    altExerciseCount: { $size: { $ifNull: ['$alternative.exercises', []] } },
                } },
            ]);
            return res.json(workouts);
        }

        const workouts = await ClientWorkout.find(query).sort({ date: 1 }).limit(limit).lean();
        res.json(workouts);
    } catch (error) {
        console.error('Error fetching client workouts:', error);
        res.status(500).json({ message: 'Error fetching workouts', error });
    }
});

// GET /api/exercise-history/:clientId?names=Squat,Bench+Press&before=2026-05-20
// Returns the most recent logged result for each exercise name, strictly before `before`.
app.get('/api/exercise-history/:clientId', authenticateToken, async (req, res) => {
    if (!assertOwnership(req, res, req.params.clientId)) return;
    try {
        const { clientId } = req.params;
        const { names, before } = req.query;
        if (!names || !before) return res.json({});

        const nameList = names.split(',').map(n => n.trim()).filter(Boolean);
        if (!nameList.length) return res.json({});

        // One aggregation query — find the most recent workout before `before`
        // that has a non-empty result for each requested exercise name.
        const history = {};
        await Promise.all(nameList.map(async (name) => {
            const workout = await ClientWorkout.findOne({
                clientId,
                date: { $lt: before },
                exercises: { $elemMatch: { name: { $regex: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }, results: { $not: /^\s*$/ } } }
            }).sort({ date: -1 }).lean();

            if (workout) {
                const ex = workout.exercises.find(e =>
                    e.name.toLowerCase() === name.toLowerCase() && e.results?.trim()
                );
                if (ex) history[name] = { date: workout.date, results: ex.results.trim() };
            }
        }));

        res.json(history);
    } catch (e) {
        console.error('Exercise history error:', e.message);
        res.status(500).json({});
    }
});

// GET /api/exercise-history/:clientId/all
// Returns every exercise the client has ever logged with results, grouped by exercise
// name and sorted newest-first within each group.  Used by the client Historial page.
app.get('/api/exercise-history/:clientId/all', authenticateToken, async (req, res) => {
    if (!assertOwnership(req, res, req.params.clientId)) return;
    try {
        const { clientId } = req.params;

        // Fetch all workouts that contain at least one exercise with a filled result.
        // We project only what we need to keep the payload small.
        const workouts = await ClientWorkout.find(
            { clientId },
            { date: 1, exercises: 1 }
        ).sort({ date: -1 }).lean();

        const byExercise = {};
        for (const workout of workouts) {
            for (const ex of (workout.exercises || [])) {
                if (!ex.name || !ex.results?.trim()) continue;
                if (!byExercise[ex.name]) byExercise[ex.name] = [];
                byExercise[ex.name].push({ date: workout.date, results: ex.results.trim() });
            }
        }

        // Sort exercise names alphabetically; entries are already newest-first.
        const exercises = Object.entries(byExercise)
            .map(([name, entries]) => ({ name, entries }))
            .sort((a, b) => a.name.localeCompare(b.name, 'es'));

        res.json({ exercises });
    } catch (e) {
        console.error('Exercise history /all error:', e.message);
        res.status(500).json({ exercises: [] });
    }
});

// Save client mood for the day — upserts the workout document so mood is stored
// even on rest days or days with no trainer-assigned workout.
app.patch('/api/client-workouts/:clientId/:date/mood', authenticateToken, async (req, res) => {
    if (!assertOwnership(req, res, req.params.clientId)) return;
    const ALLOWED_MOODS = ['amazing', 'great', 'neutral', 'tired', 'bad', ''];
    const { mood } = req.body;
    if (!ALLOWED_MOODS.includes(mood)) return res.status(400).json({ message: 'Invalid mood value.' });
    try {
        const { clientId, date } = req.params;
        const workout = await ClientWorkout.findOneAndUpdate(
            { clientId, date },
            { $set: { mood, updatedAt: Date.now() } },
            { new: true, upsert: true, setDefaultsOnInsert: true }
        );
        res.json(workout);
    } catch (error) {
        res.status(500).json({ message: 'Error saving mood.' });
    }
});

// Partial update (e.g. saving RPE without overwriting exercises/warmup/cooldown)
app.patch('/api/client-workouts/:clientId/:date', authenticateToken, async (req, res) => {
    if (!assertOwnership(req, res, req.params.clientId)) return;
    try {
        const { clientId, date } = req.params;
        // Read the BEFORE state so we only notify on a real status change
        const before = await ClientWorkout.findOne({ clientId, date });
        const wasComplete = before?.isComplete || false;
        const wasMissed   = before?.isMissed   || false;

        // A client may only write what they are supposed to own: their results,
        // effort ratings, mood and completion state. The route used to spread
        // req.body wholesale, so a hand-crafted request could rewrite the entire
        // prescription (title/exercises/warmup). Exercise swaps go through the
        // dedicated /swap route below, which validates the substitution.
        // `chosenBlock` is client-writable on purpose: picking the gym routine or
        // the at-home one is the client's call, not a change to the prescription.
        const CLIENT_WRITABLE = ['results', 'rpe', 'mood', 'isComplete', 'isMissed', 'clientNotes', 'exerciseResults', 'chosenBlock'];
        let body = req.body;
        if (req.user.role === 'client') {
            body = {};
            for (const f of CLIENT_WRITABLE) if (f in req.body) body[f] = req.body[f];
            // `exercises` is accepted from a client ONLY to carry per-exercise
            // results/rpe/isComplete back — never to change the prescription. We
            // merge those three fields onto the stored array and discard the rest.
            //
            // Applied to BOTH blocks: a client who trains the at-home routine logs
            // results against `alternative.exercises`, and those are just as much
            // theirs to write. Same merge, same three fields, same refusal to let
            // anything else through — writing it once means the alternative can
            // never accidentally become the weaker-guarded path.
            const mergeResults = (stored, incoming) => (stored || []).map((ex, i) => {
                const from = (incoming || [])[i] || {};
                const merged = ex.toObject ? ex.toObject() : { ...ex };
                if ('results'    in from) merged.results    = String(from.results || '');
                if ('isComplete' in from) merged.isComplete = !!from.isComplete;
                if ('rpe'        in from) merged.rpe        = from.rpe == null ? null : Number(from.rpe);
                return merged;
            });
            if (Array.isArray(req.body.exercises) && before) {
                body.exercises = mergeResults(before.exercises, req.body.exercises);
            }
            if (Array.isArray(req.body.alternative?.exercises) && before) {
                // Only the exercises travel — the label is the trainer's text.
                body['alternative.exercises'] =
                    mergeResults(before.alternative?.exercises, req.body.alternative.exercises);
            }
        }

        const patch = { ...body, updatedAt: Date.now() };
        // A trainer editing a day's prescription = a manual customization. Flag it
        // so a later program re-sync preserves it. (Client edits — results/rpe/
        // completion — never set this; the sync routine itself bypasses PATCH.)
        const PRESCRIPTION_FIELDS = ['title', 'exercises', 'alternative', 'warmup', 'warmupItems', 'cooldown', 'cooldownItems', 'isRest', 'restType'];
        if (req.user.role !== 'client' && PRESCRIPTION_FIELDS.some(f => f in req.body)) {
            patch.manualEdit = true;
        }
        const workout = await ClientWorkout.findOneAndUpdate(
            { clientId, date },
            { $set: patch },
            { new: true }
        );
        if (!workout) return res.status(404).json({ message: 'Workout not found' });

        const client = await User.findById(clientId);
        const clientName = client ? `${client.name} ${client.lastName || ''}`.trim() : 'Cliente';

        // Notify trainer if client submitted an RPE rating
        if (req.user.role === 'client' && req.body.rpe != null) {
            if (client) {
                const rpeLabels = { 1:'Muy fácil',2:'Fácil',3:'Moderado-bajo',4:'Moderado',5:'Algo difícil',6:'Difícil',7:'Muy difícil',8:'Muy duro',9:'Casi al máximo',10:'Máximo esfuerzo' };
                await createNotification({
                    clientId: client._id, clientName,
                    type: 'rpe_submitted',
                    title: `calificó su entrenamiento con RPE ${req.body.rpe}/10`,
                    message: `"${workout.title || 'Entrenamiento'}" · ${date} · ${rpeLabels[req.body.rpe] || ''}`
                });
            }
        }

        // Only notify on a real state transition (not on repeated toggles)
        if (req.body.isComplete === true && !wasComplete && client) {
            await createNotification({
                clientId: client._id, clientName,
                type: 'workout_completed',
                title: 'completó su entrenamiento',
                message: `"${workout.title || 'Entrenamiento'}" · ${date}`
            });
        }
        if (req.body.isMissed === true && !wasMissed && client) {
            await createNotification({
                clientId: client._id, clientName,
                type: 'workout_missed',
                title: 'marcó un entrenamiento como perdido',
                message: `"${workout.title || 'Entrenamiento'}" · ${date}`
            });
        }

        res.json(workout);
    } catch (error) {
        console.error('Error patching workout:', error);
        res.status(500).json({ message: 'Error updating workout', error });
    }
});

// Client-initiated exercise substitution.
//
// Scope is deliberately ONE DAY: it rewrites this date's slot only, never the
// program template or any future day, so a re-sync still delivers what the
// trainer prescribed. The trainer is notified rather than asked to approve —
// a client standing at a busy squat rack cannot wait for a round trip.
//
// The "same muscle group" rule is enforced HERE, not just in the UI, because the
// UI list is only a suggestion and the request is client-controlled.
app.patch('/api/client-workouts/:clientId/:date/swap', authenticateToken, async (req, res) => {
    if (!assertOwnership(req, res, req.params.clientId)) return;
    try {
        const { clientId, date } = req.params;
        const index = Number(req.body.index);
        const wanted = String(req.body.name || '').trim();
        if (!Number.isInteger(index) || index < 0) return res.status(400).json({ message: 'Índice inválido.' });
        if (!wanted) return res.status(400).json({ message: 'Falta el ejercicio de reemplazo.' });

        const workout = await ClientWorkout.findOne({ clientId, date });
        if (!workout) return res.status(404).json({ message: 'Entrenamiento no encontrado.' });
        const slot = workout.exercises?.[index];
        if (!slot) return res.status(404).json({ message: 'Ese ejercicio no existe en el día.' });

        // Tags live in Exercise.category; "General" is a placeholder, not a muscle.
        const realTags = (ex) => (Array.isArray(ex.category) ? ex.category : [ex.category])
            .filter(t => t && String(t).toLowerCase() !== 'general')
            .map(t => String(t).toLowerCase());

        const esc = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const [fromLib, toLib] = await Promise.all([
            Exercise.findOne({ name: new RegExp(`^${esc(slot.name)}$`, 'i') }).lean(),
            Exercise.findOne({ name: new RegExp(`^${esc(wanted)}$`, 'i') }).lean(),
        ]);
        if (!toLib)   return res.status(404).json({ message: 'Ese ejercicio no está en la biblioteca.' });
        if (!fromLib) return res.status(422).json({ message: 'El ejercicio original no está en la biblioteca, así que no sé qué músculos trabaja.' });

        const fromTags = realTags(fromLib);
        const shared = realTags(toLib).filter(t => fromTags.includes(t));
        if (!shared.length) {
            return res.status(422).json({ message: 'Ese ejercicio no trabaja el mismo grupo muscular.' });
        }

        const originalName = slot.swappedFrom || slot.name;   // keep the FIRST original across repeat swaps
        slot.swappedFrom = originalName;
        slot.name        = toLib.name;
        slot.videoUrl    = toLib.videoUrl || '';
        // The prescription (sets/reps) still applies, so `instructions` carries over.
        // Anything already logged belonged to the previous movement, so it doesn't.
        slot.results    = '';
        slot.rpe        = null;
        slot.isComplete = false;

        workout.updatedAt = Date.now();
        await workout.save();

        if (req.user.role === 'client') {
            const client = await User.findById(clientId).select('name lastName');
            await createNotification({
                clientId,
                clientName: client ? `${client.name} ${client.lastName || ''}`.trim() : 'Cliente',
                type: 'exercise_swapped',
                title: 'cambió un ejercicio',
                message: `${originalName} → ${toLib.name} · ${date}`,
                data: { date, index, from: originalName, to: toLib.name, shared }
            });
        }

        res.json(workout);
    } catch (error) {
        console.error('Error swapping exercise:', error);
        res.status(500).json({ message: 'Error cambiando el ejercicio.' });
    }
});

app.delete('/api/client-workouts/:clientId/:date', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const { clientId, date } = req.params;
        await ClientWorkout.findOneAndDelete({ clientId, date });
        res.json({ message: 'Workout deleted' });
    } catch (error) {
        res.status(500).json({ message: 'Error deleting workout', error });
    }
});

// ==========================================================================
// --- PROTECTED: Weight/Metrics Logs ---
// ==========================================================================

app.get('/api/weight-logs/:clientId', authenticateToken, async (req, res) => {
    if (!assertOwnership(req, res, req.params.clientId)) return;
    try {
        const logs = await WeightLog.find({ clientId: req.params.clientId }).sort({ date: -1 }).limit(100);
        res.json(logs);
    } catch (e) { res.status(500).json({ message: 'Error fetching weight logs' }); }
});

app.post('/api/weight-logs', authenticateToken, async (req, res) => {
    if (!assertOwnership(req, res, req.body.clientId)) return;
    try {
        const { clientId, date, weight, bodyFat, notes } = req.body;
        const log = await WeightLog.findOneAndUpdate(
            { clientId, date },
            { weight, bodyFat, notes },
            { new: true, upsert: true }
        );

        // Notify trainer when client logs weight
        if (req.user.role === 'client') {
            const client = await User.findById(clientId);
            if (client) {
                await createNotification({
                    clientId: client._id,
                    clientName: `${client.name} ${client.lastName || ''}`.trim(),
                    type: 'weight_update',
                    title: `registró su peso`,
                    message: `Peso: ${weight} lbs${bodyFat ? ` | Grasa: ${bodyFat}%` : ''} - ${date}`,
                    data: { date, weight, bodyFat }
                });
            }
        }

        res.json(log);
    } catch (e) { res.status(500).json({ message: 'Error saving weight log' }); }
});

// ==========================================================================
// --- PROTECTED: Body Measurements ---
// ==========================================================================

app.get('/api/body-measurements/:clientId', authenticateToken, async (req, res) => {
    if (!assertOwnership(req, res, req.params.clientId)) return;
    try {
        const measurements = await BodyMeasurement.find({ clientId: req.params.clientId })
            .sort({ date: 1 }).limit(500).lean();
        res.json(measurements);
    } catch (e) { res.status(500).json({ message: 'Error fetching body measurements' }); }
});

app.post('/api/body-measurements', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'trainer' && req.user.role !== 'admin') {
            return res.status(403).json({ message: 'Solo el entrenador puede registrar medidas.' });
        }
        const { clientId, date, weight, bodyFat, bmi, pecho, biceps, cintura, cadera, quads, calves, notes } = req.body;
        if (!clientId || !date) return res.status(400).json({ message: 'clientId y date son requeridos.' });
        const measurement = await BodyMeasurement.findOneAndUpdate(
            { clientId, date },
            { weight, bodyFat, bmi, pecho, biceps, cintura, cadera, quads, calves, notes },
            { new: true, upsert: true }
        );
        res.json(measurement);
    } catch (e) { res.status(500).json({ message: 'Error saving body measurement' }); }
});

app.patch('/api/body-measurements/:id', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'trainer' && req.user.role !== 'admin') {
            return res.status(403).json({ message: 'Solo el entrenador puede editar medidas.' });
        }
        const { date, weight, bodyFat, bmi, pecho, biceps, cintura, cadera, quads, calves, notes } = req.body;
        const updated = await BodyMeasurement.findByIdAndUpdate(
            req.params.id,
            { $set: { date, weight, bodyFat, bmi, pecho, biceps, cintura, cadera, quads, calves, notes } },
            { new: true }
        );
        if (!updated) return res.status(404).json({ message: 'Medida no encontrada.' });
        res.json(updated);
    } catch (e) { res.status(500).json({ message: 'Error updating measurement' }); }
});

app.delete('/api/body-measurements/:id', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'trainer' && req.user.role !== 'admin') {
            return res.status(403).json({ message: 'Solo el entrenador puede eliminar medidas.' });
        }
        await BodyMeasurement.findByIdAndDelete(req.params.id);
        res.json({ message: 'Medida eliminada.' });
    } catch (e) { res.status(500).json({ message: 'Error deleting measurement' }); }
});

// ==========================================================================
// --- PROTECTED: Nutrition Logs ---
// ==========================================================================

app.get('/api/nutrition-logs/:clientId', authenticateToken, async (req, res) => {
    if (!assertOwnership(req, res, req.params.clientId)) return;
    try {
        const logs = await NutritionLog.find({ clientId: req.params.clientId }).sort({ date: -1 }).limit(100);
        res.json(logs);
    } catch (e) { res.status(500).json({ message: 'Error fetching nutrition logs' }); }
});

// ── Totals, recomputed INSIDE the update ────────────────────────────────────
// An update built from an aggregation pipeline reads and writes the document in a
// single atomic step, so the sum always reflects what is actually stored.
//
// The read-then-write version that preceded this looked idempotent but was not:
// a recompute could read the document BEFORE another append's push landed and
// write its stale sum AFTER it. Ten concurrent appends stored all ten foods and
// then reported a total that was one food short.
//
// Foods store macros as STRINGS ("156"), hence $convert with onError/onNull.
const sumMacro = (field) => ({
    $round: [{ $sum: { $map: {
        input: { $cond: [
            { $isArray: '$meals' },
            { $reduce: {
                input: '$meals',
                initialValue: [],
                in: { $concatArrays: ['$$value', { $cond: [
                    { $isArray: '$$this.foods' }, '$$this.foods', [],
                ] }] },
            } },
            [],
        ] },
        as: 'f',
        in: { $convert: { input: `$$f.${field}`, to: 'double', onError: 0, onNull: 0 } },
    // 6 decimals, not 0. A day's total is the SUM of what the client logged, and
    // rounding it to whole numbers made the total disagree with its own entries
    // — worse here than anywhere, because $round is banker's rounding, so 194.5
    // became 194 while the recipe card said 195. Six decimals cuts binary noise
    // and nothing else. Same rule as FoodScale.clean.
    } } }, 6],
});

/** Atomic: recompute every macro total from the document's own current state. */
const recomputeTotals = (clientId, date) => NutritionLog.findOneAndUpdate(
    { clientId, date },
    [{ $set: {
        calories: sumMacro('calories'), protein: sumMacro('protein'),
        carbs:    sumMacro('carbs'),    fat:     sumMacro('fat'),
        rev: { $add: [{ $ifNull: ['$rev', 0] }, 1] },
    } }],
    { new: true }
);

/** Same idea for the exercise array, which is flat. */
const recomputeExercise = (clientId, date) => NutritionLog.findOneAndUpdate(
    { clientId, date },
    [{ $set: {
        exerciseCalories: { $round: [{ $sum: { $map: {
            input: { $cond: [{ $isArray: '$exercise' }, '$exercise', []] },
            as: 'e',
            in: { $convert: { input: '$$e.calories', to: 'double', onError: 0, onNull: 0 } },
        } } }, 6] },
        rev: { $add: [{ $ifNull: ['$rev', 0] }, 1] },
    } }],
    { new: true }
);

// Still needed for the create-the-day path, where there is nothing to read yet.
const macroTotals = (meals) => {
    const t = { calories: 0, protein: 0, carbs: 0, fat: 0 };
    (Array.isArray(meals) ? meals : []).forEach((m) => {
        (m?.foods || []).forEach((f) => {
            t.calories += parseFloat(f?.calories) || 0;
            t.protein  += parseFloat(f?.protein)  || 0;
            t.carbs    += parseFloat(f?.carbs)    || 0;
            t.fat       += parseFloat(f?.fat)     || 0;
        });
    });
    return { calories: Math.round(t.calories), protein: Math.round(t.protein),
             carbs: Math.round(t.carbs), fat: Math.round(t.fat) };
};

const isFood = (f) => !!f && typeof f === 'object' && typeof f.name === 'string' && f.name.trim();

/**
 * POST /api/nutrition-logs/food — APPEND one or more foods to a day.
 *
 * This is the fix for the overwrite problem. Adding food is what a client does
 * repeatedly through the day, and it is the operation that was losing data: the
 * old path required sending the entire `meals` array back, so anything added
 * elsewhere since the page loaded was wiped.
 *
 * Here the client sends only what it is ADDING. The server reads the current day,
 * appends, recomputes the totals and writes — so two devices adding different
 * foods both succeed, in either order, and neither can erase the other.
 *
 * Body: { clientId, date, mealName, foods: [ {name, calories, protein, carbs, fat, ...} ] }
 */
app.post('/api/nutrition-logs/food', authenticateToken, async (req, res) => {
    try {
        const { clientId, date, mealName, foods } = req.body;
        if (!clientId || !date) return res.status(400).json({ message: 'clientId y date son requeridos.' });
        if (!(await canTouchClient(req, clientId))) return res.status(403).json({ message: 'Forbidden' });

        const list = (Array.isArray(foods) ? foods : [foods]).filter(isFood);
        if (!list.length) return res.status(400).json({ message: 'No hay alimentos válidos que agregar.' });
        const group = (mealName || 'Comida').toString().trim() || 'Comida';

        // ── Getting the food in, with NO read-modify-write anywhere ──────────
        // Every step is a single atomic MongoDB operation. An earlier version read
        // the day, edited the array in JS and wrote it back; under ten simultaneous
        // appends only three survived, because each writer saved its own stale copy
        // over the others. There is no safe way to do that — so we never do it.
        const pushToGroup = () => NutritionLog.updateOne(
            { clientId, date, 'meals.name': group },
            { $push: { 'meals.$[g].foods': { $each: list } } },
            { arrayFilters: [{ 'g.name': group }] }
        );
        // Creating the group is atomic too: `$ne` means exactly one concurrent
        // caller can win, and the rest fall through to the push above. The unique
        // (clientId, date) index makes the upsert safe for the first write of a day.
        const createGroup = () => NutritionLog.updateOne(
            { clientId, date, 'meals.name': { $ne: group } },
            { $push: { meals: { id: 'meal_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
                                name: group, foods: [...list] } } },
            { upsert: true }
        );

        let done = (await pushToGroup()).modifiedCount > 0;
        for (let attempt = 0; !done && attempt < 5; attempt++) {
            try {
                const r = await createGroup();
                done = (r.modifiedCount > 0) || (r.upsertedCount > 0);
            } catch (e) {
                // Duplicate key: another request created the day a moment ago.
                if (e?.code !== 11000) throw e;
            }
            if (!done) done = (await pushToGroup()).modifiedCount > 0;
        }
        if (!done) return res.status(409).json({ message: 'No se pudo guardar. Intenta de nuevo.' });

        // ── Totals ───────────────────────────────────────────────────────────
        // Recomputed from what is now stored, deliberately NOT $inc-ed by a delta.
        // Recomputing is idempotent: if two of these race, both read a post-push
        // state and both write a correct sum. An $inc would drift on rounding.
        const saved = await recomputeTotals(clientId, date);
        return res.json(saved);
    } catch (e) {
        console.error('Append food error:', e);
        res.status(500).json({ message: 'Error agregando el alimento.' });
    }
});

app.post('/api/nutrition-logs/exercise', authenticateToken, async (req, res) => {
    try {
        const { clientId, date, entries } = req.body;
        if (!clientId || !date) return res.status(400).json({ message: 'clientId y date son requeridos.' });
        if (!(await canTouchClient(req, clientId))) return res.status(403).json({ message: 'Forbidden' });

        const list = (Array.isArray(entries) ? entries : [entries])
            .filter((e) => e && typeof e === 'object' && (e.name || e.calories))
            .map((e) => ({ name: String(e.name || 'Ejercicio'), calories: Math.max(0, Math.round(parseFloat(e.calories) || 0)) }));
        if (!list.length) return res.status(400).json({ message: 'No hay ejercicios válidos que agregar.' });

        // `exercise` is a flat array, so the atomic push needs no arrayFilters.
        // upsert handles the first entry of the day in the same operation.
        await NutritionLog.updateOne(
            { clientId, date },
            { $push: { exercise: { $each: list } }, $setOnInsert: { rev: 0 } },
            { upsert: true }
        );

        // Idempotent recompute, same reasoning as the food route.
        const saved = await recomputeExercise(clientId, date);
        return res.json(saved);
    } catch (e) {
        console.error('Append exercise error:', e);
        res.status(500).json({ message: 'Error agregando el ejercicio.' });
    }
});

app.post('/api/nutrition-logs', authenticateToken, async (req, res) => {
    try {
        const { clientId, date, calories, protein, carbs, fat, water, notes, mood, meals, exercise, exerciseCalories, baseRev } = req.body;

        // ── Whose day is this? ──────────────────────────────────────────────
        // `clientId` arrives in the BODY, and this route was behind
        // authenticateToken alone — so any signed-in user could name somebody
        // else's id and overwrite that person's whole day: meals, water,
        // exercise, notes. They could not read it back (the GET has always
        // called assertOwnership) but they could wipe or fabricate it.
        //
        // canTouchClient, not assertOwnership, because this route is used by the
        // trainer's copy of the client's log as well as by the client: it answers
        // "may you write this client's data" for clients, trainers and superadmin
        // in one go. Same guard the sibling append route already uses.
        if (!clientId || !date) return res.status(400).json({ message: 'clientId y date son requeridos.' });
        if (!(await canTouchClient(req, clientId))) return res.status(403).json({ message: 'Forbidden' });

        // Only update fields that were explicitly provided
        const updateFields = {};
        if (calories !== undefined) updateFields.calories = calories;
        if (protein  !== undefined) updateFields.protein  = protein;
        if (carbs    !== undefined) updateFields.carbs    = carbs;
        if (fat      !== undefined) updateFields.fat      = fat;
        if (water    !== undefined) updateFields.water    = water;
        if (notes    !== undefined) updateFields.notes    = notes;
        if (mood     !== undefined) updateFields.mood     = mood;
        if (meals    !== undefined) updateFields.meals    = meals;
        if (exercise !== undefined) updateFields.exercise = exercise;
        if (exerciseCalories !== undefined) updateFields.exerciseCalories = exerciseCalories;

        // Only create a new log (upsert) when actual nutrition/activity data is being saved.
        // Mood-only or notes-only saves should update existing logs but never create phantom 0-calorie entries.
        const hasNutritionData = calories !== undefined || protein !== undefined ||
                                 carbs !== undefined || fat !== undefined ||
                                 water !== undefined || meals !== undefined ||
                                 exercise !== undefined || exerciseCalories !== undefined;

        // ── Stale-overwrite guard ────────────────────────────────────────────
        // This route REPLACES whole arrays, so a save built from a stale copy of
        // the day erases anything added elsewhere since. A client that sends
        // `baseRev` is telling us which version it edited; if the stored document
        // has moved on, refuse and hand back the current one so it can reload.
        //
        // Omitting `baseRev` keeps the old behaviour — the apps opt in as they
        // ship, and nothing breaks in the meantime.
        if (baseRev !== undefined && (meals !== undefined || exercise !== undefined)) {
            const current = await NutritionLog.findOne({ clientId, date }).select('rev').lean();
            const storedRev = current?.rev ?? 0;
            if (current && Number(baseRev) !== storedRev) {
                const fresh = await NutritionLog.findOne({ clientId, date });
                return res.status(409).json({
                    conflict: true,
                    message: 'Este día se actualizó en otro dispositivo. Recargamos los datos más recientes.',
                    current: fresh,
                });
            }
        }

        const log = await NutritionLog.findOneAndUpdate(
            { clientId, date },
            { $set: updateFields, $inc: { rev: 1 } },
            { new: true, upsert: hasNutritionData }
        );
        if (!log) { res.json({ ok: true }); return; } // mood/notes update on non-existent log — no-op

        // Notify trainer when client logs actual nutrition (not just mood/notes)
        if (req.user.role === 'client' && hasNutritionData) {
            const client = await User.findById(clientId);
            if (client) {
                await createNotification({
                    clientId: client._id,
                    clientName: `${client.name} ${client.lastName || ''}`.trim(),
                    type: 'nutrition_logged',
                    title: `registró su nutrición`,
                    message: `${log.calories ?? 0} cal | P:${log.protein ?? 0}g C:${log.carbs ?? 0}g F:${log.fat ?? 0}g - ${date}`,
                    data: { date, calories: log.calories, protein: log.protein, carbs: log.carbs, fat: log.fat }
                });
            }
        }

        res.json(log);
    } catch (e) { res.status(500).json({ message: 'Error saving nutrition log' }); }
});

// Delete a nutrition log by its _id (trainer or the client who owns it)
app.delete('/api/nutrition-logs/:logId', authenticateToken, async (req, res) => {
    try {
        const log = await NutritionLog.findById(req.params.logId);
        if (!log) return res.status(404).json({ message: 'Log not found' });
        // Allow: the client who owns it, or a trainer
        if (req.user.role !== 'trainer' && log.clientId.toString() !== req.user.id) {
            return res.status(403).json({ message: 'Forbidden' });
        }
        await NutritionLog.findByIdAndDelete(req.params.logId);
        res.json({ message: 'Deleted' });
    } catch (e) { res.status(500).json({ message: 'Error deleting nutrition log' }); }
});

// --- Recipes (the trainer's recipe book) ---
// A trainer writes a recipe once; their clients browse it and put it in their
// diary in one tap. "Add to diary" deliberately reuses POST /api/nutrition-logs/food
// (§ "Append food"), so a recipe lands through the same atomic, concurrency-safe
// path as any other food and recomputes the day's totals server-side.

const isTrainerRole = (u) => u && (u.role === 'trainer' || u.role === 'admin');

// Whose recipe book does this user read? A trainer reads their own. A client
// reads the book of the trainer who manages them — never anyone else's. The
// superadmin reads every trainer's, which is how support sees what a client sees.
const recipeScopeFor = async (user) => {
    if (user.isSuperadmin) return {};                       // all trainers
    if (isTrainerRole(user)) return { trainerId: user.id };
    const me = await User.findById(user.id).select('trainerId').lean();
    if (!me?.trainerId) return null;                        // unassigned client: nothing to show
    return { trainerId: me.trainerId };
};

// Trim an incoming ingredient list to the stored shape. Numbers are coerced and
// floored at zero so a stray "-" or "abc" cannot poison a client's day total.
// How a food was weighed: 'seco' | 'cocido' | 'na' | ''. Four values and no
// guessing — anything unrecognised becomes '' (unknown) rather than being
// rounded to the nearest plausible answer. Defined here because it is the first
// of several write paths that need it; the browser's copy is public/food-state.js.
const FOOD_STATES = new Set(['seco', 'cocido', 'na', '']);
const cleanFoodState = (v) => (FOOD_STATES.has(String(v ?? '')) ? String(v ?? '') : '');

// The same file the browser runs, so the server and the screens cannot disagree
// about what a name is saying — the pattern food-scale.js already uses below.
const FoodState = (() => {
    const sandbox = {};
    new Function('self', fs.readFileSync(path.join(__dirname, 'public', 'food-state.js'), 'utf8'))(sandbox);
    return sandbox.FoodState;
})();

const cleanIngredients = (list) => (Array.isArray(list) ? list : [])
    .map((i) => ({
        name:     String(i?.name || '').trim().slice(0, 120),
        amount:   Math.max(0, Number(i?.amount) || 0),
        unit:     String(i?.unit || 'g').trim().slice(0, 20) || 'g',
        calories: Math.max(0, Number(i?.calories) || 0),
        protein:  Math.max(0, Number(i?.protein)  || 0),
        carbs:    Math.max(0, Number(i?.carbs)    || 0),
        fat:      Math.max(0, Number(i?.fat)      || 0),
        state:    cleanFoodState(i?.state),
    }))
    .filter((i) => i.name)
    .slice(0, 40);

const cleanTags = (list) => (Array.isArray(list) ? list : [])
    .map((t) => String(t || '').trim().slice(0, 30))
    .filter(Boolean)
    .slice(0, 8);

// GET /api/recipes — the book this user is allowed to see.
app.get('/api/recipes', authenticateToken, async (req, res) => {
    try {
        const scope = await recipeScopeFor(req.user);
        if (scope === null) return res.json([]);
        const docs = await Recipe.find({ ...scope, isArchived: { $ne: true } })
            .sort({ updatedAt: -1 }).limit(500).lean();
        res.json(docs.map(recipeOut));
    } catch (e) {
        console.error('Error fetching recipes:', e);
        res.status(500).json({ message: 'Error cargando las recetas.' });
    }
});

// POST /api/recipes — trainers only.
app.post('/api/recipes', authenticateToken, async (req, res) => {
    if (!isTrainerRole(req.user)) return res.status(403).json({ message: 'Acceso restringido.' });
    try {
        const { name, description, image, imagePos, imageAspect, tags, mealSlot, servings, ingredients } = req.body;
        if (!String(name || '').trim()) return res.status(400).json({ message: 'La receta necesita un nombre.' });
        const doc = await Recipe.create({
            trainerId:   req.user.id,
            name:        String(name).trim().slice(0, 120),
            description: String(description || '').trim().slice(0, 400),
            image:       String(image || '').trim(),
            imagePos:    String(imagePos || '50% 50%').slice(0, 24),
            imageAspect: cleanAspect(imageAspect),
            tags:        cleanTags(tags),
            mealSlot:    String(mealSlot || '').trim().slice(0, 30),
            servings:    Math.max(1, Math.round(Number(servings) || 1)),
            ingredients: cleanIngredients(ingredients),
        });
        res.status(201).json(recipeOut(doc));
    } catch (e) {
        console.error('Error creating recipe:', e);
        res.status(500).json({ message: 'Error guardando la receta.' });
    }
});

// PUT /api/recipes/:id — the owning trainer, or the superadmin.
app.put('/api/recipes/:id', authenticateToken, async (req, res) => {
    if (!isTrainerRole(req.user)) return res.status(403).json({ message: 'Acceso restringido.' });
    try {
        const doc = await Recipe.findById(req.params.id);
        if (!doc) return res.status(404).json({ message: 'Receta no encontrada.' });
        if (!req.user.isSuperadmin && String(doc.trainerId) !== String(req.user.id))
            return res.status(403).json({ message: 'Forbidden' });

        const b = req.body || {};
        if (b.name !== undefined) {
            if (!String(b.name).trim()) return res.status(400).json({ message: 'La receta necesita un nombre.' });
            doc.name = String(b.name).trim().slice(0, 120);
        }
        if (b.description !== undefined) doc.description = String(b.description || '').trim().slice(0, 400);
        if (b.image       !== undefined) doc.image    = String(b.image || '').trim();
        if (b.imagePos    !== undefined) doc.imagePos = String(b.imagePos || '50% 50%').slice(0, 24);
        if (b.imageAspect !== undefined) doc.imageAspect = cleanAspect(b.imageAspect);
        if (b.tags        !== undefined) doc.tags     = cleanTags(b.tags);
        if (b.mealSlot    !== undefined) doc.mealSlot = String(b.mealSlot || '').trim().slice(0, 30);
        if (b.servings    !== undefined) doc.servings = Math.max(1, Math.round(Number(b.servings) || 1));
        if (b.ingredients !== undefined) doc.ingredients = cleanIngredients(b.ingredients);
        await doc.save();
        res.json(recipeOut(doc));
    } catch (e) {
        console.error('Error updating recipe:', e);
        res.status(500).json({ message: 'Error guardando la receta.' });
    }
});

// DELETE /api/recipes/:id — ARCHIVES, never erases. A client may have cooked from
// this yesterday; one mis-tap should not take it out of the trainer's history.
app.delete('/api/recipes/:id', authenticateToken, async (req, res) => {
    if (!isTrainerRole(req.user)) return res.status(403).json({ message: 'Acceso restringido.' });
    try {
        const doc = await Recipe.findById(req.params.id);
        if (!doc) return res.status(404).json({ message: 'Receta no encontrada.' });
        if (!req.user.isSuperadmin && String(doc.trainerId) !== String(req.user.id))
            return res.status(403).json({ message: 'Forbidden' });
        doc.isArchived = true;
        await doc.save();
        res.json({ message: 'Archivada' });
    } catch (e) {
        console.error('Error archiving recipe:', e);
        res.status(500).json({ message: 'Error eliminando la receta.' });
    }
});

// POST /api/recipes/image — the recipe photo. Same Cloudinary helper and multer
// instance as the blog cover: the full composition is kept and framing is a
// display-time concern (imagePos), so a photo can be re-cropped without re-upload.
app.post('/api/recipes/image', authenticateToken, coverUpload.single('photo'), async (req, res) => {
    if (!isTrainerRole(req.user)) return res.status(403).json({ message: 'Acceso restringido.' });
    try {
        if (!req.file) return res.status(400).json({ message: 'No se recibió ninguna imagen.' });
        const result = await uploadToCloudinary(req.file.buffer, {
            folder: 'fitbysuarez/recipes',
            format: 'jpg',          // normalises the HEIC an iPhone hands over
            transformation: [{ quality: 'auto', width: 1600, crop: 'limit' }],
        });
        // Hand back the shape too: the editor preselects the frame that matches the
        // photo, so a portrait shot is not letterboxed unless he chooses it.
        res.json({
            image:  result.secure_url,
            width:  result.width,
            height: result.height,
            aspect: result.height > result.width ? 'portrait' : 'landscape',
        });
    } catch (e) {
        console.error('Error uploading recipe image:', e);
        res.status(500).json({ message: e?.message || 'Error subiendo la imagen.' });
    }
});

// --- Meal Prep -------------------------------------------------------------
// The five things an element can be. Anything else is stored as 'free', which
// simply means it never scales.
const MEAL_ITEM_ROLES = new Set(['protein', 'carb', 'fat', 'veg', 'free']);

// Elements arrive parsed by the browser (public/meal-item.js owns the parsing,
// so the trainer sees exactly what will be stored). The server's job is only to
// bound them — these end up rendered straight into a client's day.
// `withAlts` recurses exactly one level: an element may carry alternatives, an
// alternative may not. Filtering happens after the recursion, so a nameless
// element taking its alternatives with it cannot shift anybody else's.
const cleanMealItems = (list, max, withAlts = false) => (Array.isArray(list) ? list : []).slice(0, max)
    .map((it) => {
        const out = {
            name:   String(it?.name || '').trim().slice(0, 200),
            amount: Math.max(0, Math.min(10000, Number(it?.amount) || 0)),
            unit:   String(it?.unit || '').trim().slice(0, 20),
            role:   MEAL_ITEM_ROLES.has(String(it?.role)) ? String(it.role) : 'free',
            state:  cleanFoodState(it?.state),
        };
        if (withAlts) out.alternatives = cleanMealItems(it?.alternatives, 6);
        return out;
    })
    .filter((it) => it.name);

// A plate's sentence, rebuilt from its elements. Deliberately plainer than the
// browser's version (no fractions, no rounding) — this is the fallback copy, and
// the client renders from the elements themselves.
const MEAL_STATE_WORD = { seco: 'en seco', cocido: 'cocido' };
const mealPlateText = (items) => items
    .map((it) => [it.amount ? `${Math.round(it.amount * 100) / 100}${it.unit ? ` ${it.unit}` : ''}` : '', it.name,
        // The fallback sentence says it too — it is all a plate written before
        // elements existed has to go on. Skipped when the NAME already says it,
        // or "avena en seco" comes out as "avena en seco (en seco)".
        (MEAL_STATE_WORD[it.state] && !FoodState.fromName(it.name)) ? `(${MEAL_STATE_WORD[it.state]})` : '']
        .filter(Boolean).join(' '))
    .join(' · ').slice(0, 600);

// The trainer's per-element amounts for ONE client. Same bounds as a plan's own
// amounts, and the same key a swap uses, minus the client: week, prep, slot and
// the element's name. An entry with no name addresses nothing and is dropped.
const cleanMealAmounts = (list) => (Array.isArray(list) ? list : []).slice(0, 2000)
    .map((a) => ({
        week:   Math.max(1, Math.min(52, Math.round(Number(a?.week) || 1))),
        option: String(a?.option || 'A').trim().slice(0, 2).toUpperCase() || 'A',
        slot:   String(a?.slot || '').trim().slice(0, 30),
        name:   String(a?.name || '').trim().slice(0, 200),
        amount: Math.max(0, Math.min(10000, Number(a?.amount) || 0)),
    }))
    .filter((a) => a.name && a.amount > 0);

// The four numbers a plate is scaled against. Zero means "not set", which the
// scaling reads as "do not scale" rather than as a goal of zero.
const cleanMealGoals = (g) => ({
    calories: Math.max(0, Math.min(20000, Math.round(Number(g?.calories) || 0))),
    protein:  Math.max(0, Math.min(1000,  Math.round(Number(g?.protein)  || 0))),
    carbs:    Math.max(0, Math.min(2000,  Math.round(Number(g?.carbs)    || 0))),
    fat:      Math.max(0, Math.min(1000,  Math.round(Number(g?.fat)      || 0))),
});

// What the client's plates are scaled against: the goals frozen onto the
// assignment when the trainer prepared it, or — for a plan assigned before
// preparation existed — the client's own macro goals, read live.
const mealGoalsFor = (assignment, macroSettings) => {
    const g = assignment?.goals || {};
    if (g.calories || g.protein || g.carbs || g.fat) {
        return { calories: g.calories || 0, protein: g.protein || 0, carbs: g.carbs || 0, fat: g.fat || 0 };
    }
    const ms = macroSettings || {};
    return {
        calories: Number(ms.targetCal)   || 0,
        protein:  Number(ms.goalProtein) || 0,
        carbs:    Number(ms.goalCarbs)   || 0,
        fat:      Number(ms.goalFat)     || 0,
    };
};

// Trim an incoming plan to the stored shape. Everything is bounded, because
// these strings are rendered straight into a client's day.
const cleanMealPlanWeeks = (weeks) => (Array.isArray(weeks) ? weeks : [])
    .slice(0, 52)
    .map((w, i) => ({
        week:      Math.max(1, Math.round(Number(w?.week) || i + 1)),
        objective: String(w?.objective || '').trim().slice(0, 400),
        calories:  Math.max(0, Math.round(Number(w?.calories) || 0)),
        protein:   Math.max(0, Math.round(Number(w?.protein)  || 0)),
        carbs:     Math.max(0, Math.round(Number(w?.carbs)    || 0)),
        fat:       Math.max(0, Math.round(Number(w?.fat)      || 0)),
        // A deficit is a negative number in everyday speech but a magnitude here;
        // the sign is in the label, not the data.
        deficit:   Math.max(0, Math.round(Math.abs(Number(w?.deficit) || 0))),
        options: (Array.isArray(w?.options) ? w.options : []).slice(0, 4).map((o, oi) => ({
            key:   String(o?.key || String.fromCharCode(65 + oi)).trim().slice(0, 2).toUpperCase(),
            label: String(o?.label || '').trim().slice(0, 40),
            meals: (Array.isArray(o?.meals) ? o.meals : []).slice(0, 8).map((m) => {
                const items = cleanMealItems(m?.items, 10, true);
                return {
                    slot: String(m?.slot || '').trim().slice(0, 30),
                    // Elements win when there are any: the prose is a rendering of
                    // them, so storing a stale sentence beside them is a lie waiting
                    // to be read by whatever still looks at text.
                    text: items.length ? mealPlateText(items) : String(m?.text || '').trim().slice(0, 600),
                    items,
                    alternatives: (Array.isArray(m?.alternatives) ? m.alternatives : [])
                        .map((a) => String(a || '').trim().slice(0, 600)).filter(Boolean).slice(0, 6),
                };
            }).filter((m) => m.slot || m.text || m.items.length),
        })).filter((o) => o.meals.length),
    }))
    .filter((w) => w.options.length);

// Which week is this client on? Counted from the start date so the plan moves
// forward by itself. Before the start date they see week 1; after the last week
// they stay on the last one rather than falling off the end.
const mealPlanWeekFor = (startDate, weekCount) => {
    if (!weekCount) return 1;
    const start = Date.parse(`${startDate}T00:00:00`);
    if (!startDate || Number.isNaN(start)) return 1;
    const today = Date.parse(`${new Date().toISOString().split('T')[0]}T00:00:00`);
    const days  = Math.floor((today - start) / 86400000);
    return Math.min(weekCount, Math.max(1, Math.floor(days / 7) + 1));
};

// Whose plans does this user administer? Same rule as the recipe book: a trainer
// owns theirs, the superadmin sees every trainer's, a client owns none.
const mealPlanScopeFor = async (user) => {
    if (user.isSuperadmin) return {};
    if (isTrainerRole(user)) return { trainerId: user.id };
    return null;
};

// GET /api/meal-plans — the trainer's plans, each with how many clients are on it.
app.get('/api/meal-plans', authenticateToken, async (req, res) => {
    try {
        const scope = await mealPlanScopeFor(req.user);
        if (scope === null) return res.status(403).json({ message: 'Acceso restringido.' });
        const plans = await MealPlan.find({ ...scope, isArchived: { $ne: true } })
            .sort({ updatedAt: -1 }).limit(200).lean();
        const counts = await MealPlanAssignment.aggregate([
            { $match: { planId: { $in: plans.map((p) => p._id) } } },
            { $group: { _id: '$planId', n: { $sum: 1 } } },
        ]);
        const byPlan = new Map(counts.map((c) => [String(c._id), c.n]));
        res.json(plans.map((p) => ({ ...p, assignedCount: byPlan.get(String(p._id)) || 0 })));
    } catch (e) {
        console.error('Error fetching meal plans:', e);
        res.status(500).json({ message: 'Error cargando los planes.' });
    }
});

// POST /api/meal-plans — trainers only.
app.post('/api/meal-plans', authenticateToken, async (req, res) => {
    if (!isTrainerRole(req.user)) return res.status(403).json({ message: 'Acceso restringido.' });
    try {
        const { name, description, weeks } = req.body;
        if (!String(name || '').trim()) return res.status(400).json({ message: 'El plan necesita un nombre.' });
        const doc = await MealPlan.create({
            trainerId:   req.user.id,
            name:        String(name).trim().slice(0, 120),
            description: String(description || '').trim().slice(0, 400),
            weeks:       cleanMealPlanWeeks(weeks),
        });
        res.status(201).json(doc.toObject());
    } catch (e) {
        console.error('Error creating meal plan:', e);
        res.status(500).json({ message: 'Error guardando el plan.' });
    }
});

// PUT /api/meal-plans/:id — the owning trainer, or the superadmin.
app.put('/api/meal-plans/:id', authenticateToken, async (req, res) => {
    if (!isTrainerRole(req.user)) return res.status(403).json({ message: 'Acceso restringido.' });
    try {
        const doc = await MealPlan.findById(req.params.id);
        if (!doc) return res.status(404).json({ message: 'Plan no encontrado.' });
        if (String(doc.trainerId) !== String(req.user.id) && !(await isSuperadmin(req)))
            return res.status(403).json({ message: 'Acceso restringido.' });
        const b = req.body || {};
        if (b.name !== undefined) {
            if (!String(b.name).trim()) return res.status(400).json({ message: 'El plan necesita un nombre.' });
            doc.name = String(b.name).trim().slice(0, 120);
        }
        if (b.description !== undefined) doc.description = String(b.description || '').trim().slice(0, 400);
        if (b.weeks !== undefined)       doc.weeks = cleanMealPlanWeeks(b.weeks);
        await doc.save();
        res.json(doc.toObject());
    } catch (e) {
        console.error('Error updating meal plan:', e);
        res.status(500).json({ message: 'Error guardando el plan.' });
    }
});

// DELETE /api/meal-plans/:id — archives it and takes every client off it, so
// nobody is left following a plan their trainer has retired.
app.delete('/api/meal-plans/:id', authenticateToken, async (req, res) => {
    if (!isTrainerRole(req.user)) return res.status(403).json({ message: 'Acceso restringido.' });
    try {
        const doc = await MealPlan.findById(req.params.id);
        if (!doc) return res.status(404).json({ message: 'Plan no encontrado.' });
        if (String(doc.trainerId) !== String(req.user.id) && !(await isSuperadmin(req)))
            return res.status(403).json({ message: 'Acceso restringido.' });
        doc.isArchived = true;
        await doc.save();
        await MealPlanAssignment.deleteMany({ planId: doc._id });
        res.json({ ok: true });
    } catch (e) {
        console.error('Error deleting meal plan:', e);
        res.status(500).json({ message: 'Error eliminando el plan.' });
    }
});

// GET /api/meal-plans/:id/assignments — who is on this plan, and since when.
app.get('/api/meal-plans/:id/assignments', authenticateToken, async (req, res) => {
    if (!isTrainerRole(req.user)) return res.status(403).json({ message: 'Acceso restringido.' });
    try {
        const plan = await MealPlan.findById(req.params.id).select('trainerId weeks').lean();
        if (!plan) return res.status(404).json({ message: 'Plan no encontrado.' });
        if (String(plan.trainerId) !== String(req.user.id) && !(await isSuperadmin(req)))
            return res.status(403).json({ message: 'Acceso restringido.' });
        const rows = await MealPlanAssignment.find({ planId: plan._id }).lean();
        res.json(rows.map((a) => ({
            clientId:  String(a.clientId),
            startDate: a.startDate,
            option:    a.option,
            week:      mealPlanWeekFor(a.startDate, (plan.weeks || []).length),
        })));
    } catch (e) {
        console.error('Error fetching assignments:', e);
        res.status(500).json({ message: 'Error cargando las asignaciones.' });
    }
});

// PUT /api/meal-plans/:id/assignments — the whole roster for this plan, in one
// call. Clients dropped from the list come off the plan; clients already on it
// keep their start date and their swaps.
app.put('/api/meal-plans/:id/assignments', authenticateToken, async (req, res) => {
    if (!isTrainerRole(req.user)) return res.status(403).json({ message: 'Acceso restringido.' });
    try {
        const plan = await MealPlan.findById(req.params.id);
        if (!plan) return res.status(404).json({ message: 'Plan no encontrado.' });
        if (String(plan.trainerId) !== String(req.user.id) && !(await isSuperadmin(req)))
            return res.status(403).json({ message: 'Acceso restringido.' });

        const startDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.startDate || ''))
            ? String(req.body.startDate) : new Date().toISOString().split('T')[0];
        const wanted = [...new Set((Array.isArray(req.body?.clientIds) ? req.body.clientIds : [])
            .map(String).filter((id) => mongoose.Types.ObjectId.isValid(id)))].slice(0, 500);

        // Only this trainer's own clients, so a crafted id cannot put someone
        // else's client on this plan.
        const mine = await User.find({ _id: { $in: wanted }, role: 'client',
            ...(await isSuperadmin(req) ? {} : { trainerId: req.user.id }) }).select('_id').lean();
        const allowed = mine.map((u) => String(u._id));

        await MealPlanAssignment.deleteMany({ planId: plan._id, clientId: { $nin: allowed } });
        for (const clientId of allowed) {
            await MealPlanAssignment.updateOne(
                { clientId },
                {
                    // Putting a client on the roster IS authorising them: it is the
                    // trainer's own action, so it clears a pending request too.
                    $set: { planId: plan._id, trainerId: plan.trainerId, status: 'ready', preparedAt: new Date() },
                    // A client already running stays where they are; only a client
                    // new to this plan gets today's start date and option A.
                    $setOnInsert: { startDate, option: 'A', swaps: [] },
                },
                { upsert: true },
            );
        }
        res.json({ ok: true, assigned: allowed.length });
    } catch (e) {
        console.error('Error assigning meal plan:', e);
        res.status(500).json({ message: 'Error asignando el plan.' });
    }
});

// GET /api/my-meal-plan — what the signed-in client is following, if anything.
app.get('/api/my-meal-plan', authenticateToken, async (req, res) => {
    try {
        const a = await MealPlanAssignment.findOne({ clientId: req.user.id }).lean();
        if (!a) return res.json(null);
        // A request is all there is until the trainer prepares one. Nothing of
        // any plan is sent back — not the name, not a week — because a plan the
        // trainer has not authorised is not this client's plan.
        if (a.status === 'requested' || !a.planId) {
            return res.json({ status: 'requested', requestedAt: a.requestedAt || null });
        }
        const plan = await MealPlan.findOne({ _id: a.planId, isArchived: { $ne: true } }).lean();
        if (!plan) return res.json(null);
        // The macros the plates are rewritten against ride along rather than
        // being applied here: the week being looked at is a front-end decision,
        // and every week has its own targets to scale from.
        const me = await User.findById(req.user.id).select('macroSettings').lean();
        res.json({
            status:      'ready',
            plan,
            startDate:   a.startDate,
            option:      a.option || 'A',
            swaps:       a.swaps || [],
            // The trainer's own numbers, which win over the arithmetic.
            amounts:     a.amounts || [],
            currentWeek: mealPlanWeekFor(a.startDate, (plan.weeks || []).length),
            goals:       mealGoalsFor(a, me?.macroSettings),
        });
    } catch (e) {
        console.error('Error fetching my meal plan:', e);
        res.status(500).json({ message: 'Error cargando tu plan.' });
    }
});

// PUT /api/my-meal-plan — the client's own two knobs: which prep they are
// cooking this week, and the plates they swapped out.
app.put('/api/my-meal-plan', authenticateToken, async (req, res) => {
    try {
        const a = await MealPlanAssignment.findOne({ clientId: req.user.id });
        if (!a) return res.status(404).json({ message: 'No tienes un plan asignado.' });
        const b = req.body || {};
        if (b.option !== undefined) {
            const key = String(b.option || '').trim().slice(0, 2).toUpperCase();
            if (key) a.option = key;
        }
        // One swap at a time, identified by the element it replaces. An empty
        // text is how a client puts the original back: the row is dropped rather
        // than storing a copy of what the plan already says.
        if (b.swap) {
            const week = Math.max(1, Math.round(Number(b.swap.week) || 1));
            const slot = String(b.swap.slot || '').trim().slice(0, 30);
            const from = String(b.swap.from || '').trim().slice(0, 200);
            const text = String(b.swap.text || '').trim().slice(0, 600);
            if (slot) {
                a.swaps = (a.swaps || []).filter((s) => !(s.week === week && s.slot === slot && (s.from || '') === from));
                if (text) {
                    a.swaps.push({
                        week, slot, from, text,
                        amount: Math.max(0, Math.min(10000, Number(b.swap.amount) || 0)),
                        unit:   String(b.swap.unit || '').trim().slice(0, 20),
                        role:   MEAL_ITEM_ROLES.has(String(b.swap.role)) ? String(b.swap.role) : 'free',
                        state:  cleanFoodState(b.swap.state),
                    });
                }
            }
        }
        await a.save();
        res.json({ ok: true, option: a.option, swaps: a.swaps });
    } catch (e) {
        console.error('Error updating my meal plan:', e);
        res.status(500).json({ message: 'Error guardando el cambio.' });
    }
});

// POST /api/my-meal-plan/request — the one move a client has here: asking.
//
// A client cannot put themselves on a plan, pick one, or see one before it is
// prepared. They can knock, and the knock arrives as a notification, because a
// meal plan is written FROM an evaluation by the person who did the evaluating.
app.post('/api/my-meal-plan/request', authenticateToken, async (req, res) => {
    if (req.user.role !== 'client') return res.status(403).json({ message: 'Solo un cliente puede pedir un plan.' });
    try {
        const existing = await MealPlanAssignment.findOne({ clientId: req.user.id });
        if (existing && existing.status === 'ready' && existing.planId) {
            return res.status(409).json({ message: 'Ya tienes un plan preparado.' });
        }
        const me = await User.findById(req.user.id).select('name lastName trainerId').lean();
        if (!me) return res.status(404).json({ message: 'Usuario no encontrado.' });

        // Asking twice does not notify twice. A client tapping the button again
        // because nothing visibly happened must not fill the trainer's bell with
        // the same sentence; the pending request is already there to act on.
        const already = existing && existing.status === 'requested' && existing.requestedAt;
        if (!already) {
            await MealPlanAssignment.updateOne(
                { clientId: req.user.id },
                {
                    $set: { status: 'requested', requestedAt: new Date(), planId: null,
                        trainerId: me.trainerId || existing?.trainerId || req.user.id },
                    $setOnInsert: { startDate: '', option: 'A', swaps: [], amounts: [] },
                },
                { upsert: true },
            );
            const who = `${me.name || ''} ${me.lastName || ''}`.trim() || 'Un cliente';
            await createNotification({
                clientId:   req.user.id,
                clientName: who,
                type:       'meal_plan_requested',
                title:      'Pidió su meal prep',
                message:    `${who} te pidió sus recomendaciones nutricionales. Prepárale el plan desde su última evaluación.`,
                data:       { clientId: String(req.user.id) },
            });
        }
        const row = await MealPlanAssignment.findOne({ clientId: req.user.id }).lean();
        res.json({ ok: true, status: 'requested', requestedAt: row?.requestedAt || null, repeated: Boolean(already) });
    } catch (e) {
        console.error('Error requesting meal plan:', e);
        res.status(500).json({ message: 'Error enviando la solicitud.' });
    }
});

// Whose meal plans may this user prepare? A trainer their own clients', the
// superadmin anyone's, a client nobody's.
const mealPlanClientFilter = async (req) => (await isSuperadmin(req))
    ? { role: 'client', isDeleted: { $ne: true } }
    : { role: 'client', isDeleted: { $ne: true }, trainerId: req.user.id };

// The date of the client's most recent evaluation — the weigh-in the macro
// calculator worked from, and therefore what the plan should be written to.
const latestEvalFor = async (clientId) => {
    const m = await BodyMeasurement.findOne({ clientId }).sort({ date: -1, createdAt: -1 })
        .select('date weight bodyFat').lean();
    return m ? { date: m.date || '', weight: m.weight ?? null, bodyFat: m.bodyFat ?? null } : null;
};

// GET /api/meal-plan-requests/count — how many clients are waiting on a plan.
//
// The request itself was never the fragile part: it is a durable
// MealPlanAssignment with status 'requested', and it sits there until somebody
// prepares the plan. What was fragile was *noticing*. The only signal was a
// notification, and a notification is read once and gone -- so a request made in
// November could sit unanswered with nothing on screen ever mentioning it again.
//
// This is deliberately a count and nothing else: it is polled to paint a badge
// that must be cheap enough to ask for on every section change.
app.get('/api/meal-plan-requests/count', authenticateToken, async (req, res) => {
    if (!isTrainerRole(req.user)) return res.status(403).json({ message: 'Acceso restringido.' });
    try {
        const clients = await User.find(await mealPlanClientFilter(req)).select('_id').limit(1000).lean();
        const count = await MealPlanAssignment.countDocuments({
            clientId: { $in: clients.map((c) => c._id) },
            status: 'requested',
        });
        res.json({ count });
    } catch (e) {
        res.status(500).json({ message: 'Error contando solicitudes.' });
    }
});

// GET /api/meal-plan-clients — every client this trainer has, and where their
// meal prep stands. One call, because the panel is a single list: who is
// waiting, who is running, and who has had a new evaluation since their plan
// was written.
app.get('/api/meal-plan-clients', authenticateToken, async (req, res) => {
    if (!isTrainerRole(req.user)) return res.status(403).json({ message: 'Acceso restringido.' });
    try {
        const clients = await User.find(await mealPlanClientFilter(req))
            .select('name lastName email macroSettings').sort({ name: 1 }).limit(1000).lean();
        const ids = clients.map((c) => c._id);
        const [rows, plans, evals] = await Promise.all([
            MealPlanAssignment.find({ clientId: { $in: ids } }).lean(),
            MealPlan.find({ isArchived: { $ne: true } }).select('name weeks').lean(),
            BodyMeasurement.aggregate([
                { $match: { clientId: { $in: ids } } },
                { $sort: { date: 1 } },
                { $group: { _id: '$clientId', date: { $last: '$date' } } },
            ]),
        ]);
        const byClient = new Map(rows.map((a) => [String(a.clientId), a]));
        const byPlan   = new Map(plans.map((p) => [String(p._id), p]));
        const byEval   = new Map(evals.map((e) => [String(e._id), e.date]));

        res.json(clients.map((c) => {
            const a    = byClient.get(String(c._id));
            const plan = a?.planId ? byPlan.get(String(a.planId)) : null;
            return {
                clientId:  String(c._id),
                name:      `${c.name || ''} ${c.lastName || ''}`.trim() || c.email,
                status:    a ? (a.planId && a.status === 'ready' ? 'ready' : 'requested') : 'none',
                planId:    a?.planId ? String(a.planId) : '',
                planName:  plan?.name || '',
                startDate: a?.startDate || '',
                week:      plan ? mealPlanWeekFor(a.startDate, (plan.weeks || []).length) : 0,
                weeks:     (plan?.weeks || []).length,
                requestedAt: a?.requestedAt || null,
                preparedAt:  a?.preparedAt  || null,
                evalDate:    byEval.get(String(c._id)) || '',
                // The evaluation the plan was written from, so a newer one can be
                // pointed out rather than quietly rewriting anybody's amounts.
                planEvalDate: a?.evalDate || '',
                tuned:       (a?.amounts || []).length,
            };
        }));
    } catch (e) {
        console.error('Error listing meal plan clients:', e);
        res.status(500).json({ message: 'Error cargando los clientes.' });
    }
});

// GET /api/meal-plan-prep/:clientId — everything the preparation sheet needs
// for ONE client: what they are on now, the amounts already tuned for them, and
// the macros their latest evaluation produced, which is what a fresh plan is
// written to by default.
app.get('/api/meal-plan-prep/:clientId', authenticateToken, async (req, res) => {
    if (!isTrainerRole(req.user)) return res.status(403).json({ message: 'Acceso restringido.' });
    if (!mongoose.Types.ObjectId.isValid(String(req.params.clientId || '')))
        return res.status(404).json({ message: 'Cliente no encontrado.' });
    try {
        const client = await User.findOne({ _id: req.params.clientId, ...(await mealPlanClientFilter(req)) })
            .select('name lastName email macroSettings').lean();
        if (!client) return res.status(404).json({ message: 'Cliente no encontrado.' });
        const [a, evaluation] = await Promise.all([
            MealPlanAssignment.findOne({ clientId: client._id }).lean(),
            latestEvalFor(client._id),
        ]);
        const ms = client.macroSettings || {};
        res.json({
            clientId: String(client._id),
            name:     `${client.name || ''} ${client.lastName || ''}`.trim() || client.email,
            status:   a ? (a.planId && a.status === 'ready' ? 'ready' : 'requested') : 'none',
            planId:   a?.planId ? String(a.planId) : '',
            startDate: a?.startDate || '',
            requestedAt: a?.requestedAt || null,
            preparedAt:  a?.preparedAt  || null,
            goals:    mealGoalsFor(a, ms),
            amounts:  a?.amounts || [],
            planEvalDate: a?.evalDate || '',
            evaluation,
            // What the macro calculator last applied for this client. The default
            // the sheet opens on, because it is the evaluation already turned into
            // numbers — no second, slightly different calculation of our own.
            evalGoals: {
                calories: Number(ms.targetCal)   || 0,
                protein:  Number(ms.goalProtein) || 0,
                carbs:    Number(ms.goalCarbs)   || 0,
                fat:      Number(ms.goalFat)     || 0,
            },
        });
    } catch (e) {
        console.error('Error loading meal plan prep:', e);
        res.status(500).json({ message: 'Error cargando la preparación.' });
    }
});

// PUT /api/meal-plan-prep/:clientId — the trainer authorising and tuning one
// client's plan. This is the only way a client's plan becomes visible to them.
app.put('/api/meal-plan-prep/:clientId', authenticateToken, async (req, res) => {
    if (!isTrainerRole(req.user)) return res.status(403).json({ message: 'Acceso restringido.' });
    if (!mongoose.Types.ObjectId.isValid(String(req.params.clientId || '')))
        return res.status(404).json({ message: 'Cliente no encontrado.' });
    try {
        const client = await User.findOne({ _id: req.params.clientId, ...(await mealPlanClientFilter(req)) })
            .select('_id trainerId').lean();
        if (!client) return res.status(404).json({ message: 'Cliente no encontrado.' });

        const b = req.body || {};
        // Checked before the query: a malformed id makes Mongoose throw, which
        // would come back as a 500 for what is plainly a bad request.
        if (!mongoose.Types.ObjectId.isValid(String(b.planId || '')))
            return res.status(400).json({ message: 'Elige un plan.' });
        const plan = await MealPlan.findOne({ _id: b.planId, isArchived: { $ne: true } }).select('trainerId').lean();
        if (!plan) return res.status(400).json({ message: 'Elige un plan.' });
        if (String(plan.trainerId) !== String(req.user.id) && !(await isSuperadmin(req)))
            return res.status(403).json({ message: 'Acceso restringido.' });

        const startDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.startDate || ''))
            ? String(b.startDate) : new Date().toISOString().split('T')[0];

        const existing = await MealPlanAssignment.findOne({ clientId: client._id });
        // Moving a client to a different plan drops the swaps they made on the
        // old one: those name foods that are not on the new plan's plates, and a
        // swap that points at nothing is worse than no swap at all.
        const keepSwaps = existing && String(existing.planId || '') === String(plan._id);

        await MealPlanAssignment.updateOne(
            { clientId: client._id },
            {
                $set: {
                    planId:     plan._id,
                    trainerId:  client.trainerId || req.user.id,
                    status:     'ready',
                    preparedAt: new Date(),
                    startDate,
                    goals:      cleanMealGoals(b.goals),
                    amounts:    cleanMealAmounts(b.amounts),
                    evalDate:   String(b.evalDate || '').trim().slice(0, 10),
                    ...(keepSwaps ? {} : { swaps: [] }),
                },
                $setOnInsert: { option: 'A' },
            },
            { upsert: true },
        );
        const row = await MealPlanAssignment.findOne({ clientId: client._id }).lean();
        res.json({ ok: true, status: 'ready', tuned: (row?.amounts || []).length });
    } catch (e) {
        console.error('Error preparing meal plan:', e);
        res.status(500).json({ message: 'Error preparando el plan.' });
    }
});

// DELETE /api/meal-plan-prep/:clientId — take this client off their plan. The
// row goes entirely, pending request included, so the client is back to the
// button and nothing half-authorised is left behind.
app.delete('/api/meal-plan-prep/:clientId', authenticateToken, async (req, res) => {
    if (!isTrainerRole(req.user)) return res.status(403).json({ message: 'Acceso restringido.' });
    if (!mongoose.Types.ObjectId.isValid(String(req.params.clientId || '')))
        return res.status(404).json({ message: 'Cliente no encontrado.' });
    try {
        const client = await User.findOne({ _id: req.params.clientId, ...(await mealPlanClientFilter(req)) })
            .select('_id').lean();
        if (!client) return res.status(404).json({ message: 'Cliente no encontrado.' });
        await MealPlanAssignment.deleteOne({ clientId: client._id });
        res.json({ ok: true });
    } catch (e) {
        console.error('Error removing meal plan:', e);
        res.status(500).json({ message: 'Error quitando el plan.' });
    }
});

// --- Saved meal combos (per client) ---
// List the current user's saved combos, newest first.
app.get('/api/saved-meals', authenticateToken, async (req, res) => {
    try {
        const meals = await SavedMeal.find({ clientId: req.user.id })
            .sort({ createdAt: -1 }).limit(300).lean();
        res.json(meals);
    } catch (e) { res.status(500).json({ message: 'Error fetching saved meals' }); }
});

// Save a combo (snapshot of a meal's foods). Body: { name, mealSlot, foods: [...] }
app.post('/api/saved-meals', authenticateToken, async (req, res) => {
    try {
        const { name, mealSlot, foods } = req.body;
        if (!name || !Array.isArray(foods) || foods.length === 0)
            return res.status(400).json({ message: 'Se requiere un nombre y al menos un alimento.' });
        const clean = foods.map(f => ({
            name: f.name || 'Sin nombre',
            calories: Number(f.calories) || 0, protein: Number(f.protein) || 0,
            carbs: Number(f.carbs) || 0, fat: Number(f.fat) || 0,
            servingAmount: f.servingAmount != null ? Number(f.servingAmount) : null,
            servingUnit: f.servingUnit || '',
        }));
        const meal = await SavedMeal.create({ clientId: req.user.id, name, mealSlot: mealSlot || '', foods: clean });
        res.status(201).json(meal);
    } catch (e) { res.status(500).json({ message: 'Error saving meal combo' }); }
});

// Update one of the user's own combos in place (rename / add / remove / edit items).
// Overwrites the existing saved entry. Body: { name?, mealSlot?, foods: [...] }
app.put('/api/saved-meals/:id', authenticateToken, async (req, res) => {
    try {
        const meal = await SavedMeal.findById(req.params.id);
        if (!meal) return res.status(404).json({ message: 'No encontrado' });
        if (meal.clientId.toString() !== req.user.id) return res.status(403).json({ message: 'Forbidden' });
        const { name, mealSlot, foods } = req.body;
        if (!name || !Array.isArray(foods) || foods.length === 0)
            return res.status(400).json({ message: 'Se requiere un nombre y al menos un alimento.' });
        meal.name = name;
        if (mealSlot !== undefined) meal.mealSlot = mealSlot || '';
        meal.foods = foods.map(f => ({
            name: f.name || 'Sin nombre',
            calories: Number(f.calories) || 0, protein: Number(f.protein) || 0,
            carbs: Number(f.carbs) || 0, fat: Number(f.fat) || 0,
            servingAmount: f.servingAmount != null ? Number(f.servingAmount) : null,
            servingUnit: f.servingUnit || '',
        }));
        await meal.save();
        res.json(meal);
    } catch (e) { res.status(500).json({ message: 'Error updating saved meal' }); }
});

// Delete one of the user's own combos.
app.delete('/api/saved-meals/:id', authenticateToken, async (req, res) => {
    try {
        const meal = await SavedMeal.findById(req.params.id);
        if (!meal) return res.status(404).json({ message: 'No encontrado' });
        if (meal.clientId.toString() !== req.user.id) return res.status(403).json({ message: 'Forbidden' });
        await SavedMeal.findByIdAndDelete(req.params.id);
        res.json({ message: 'Deleted' });
    } catch (e) { res.status(500).json({ message: 'Error deleting saved meal' }); }
});

// ==========================================================================
// --- PROTECTED: Personal Food Library (per-client foods saved for reuse) ---
// ==========================================================================

// List client's personal food library, sorted by requested criteria
app.get('/api/personal-foods', authenticateToken, async (req, res) => {
    try {
        const { sort } = req.query;
        let sortQuery = { createdAt: -1 };
        if (sort === 'frequent') sortQuery = { timesUsed: -1, createdAt: -1 };

        const foods = await PersonalFoodLibrary.find({ clientId: req.user.id })
            .sort(sortQuery).limit(500).lean();
        res.json(foods);
    } catch (e) { res.status(500).json({ message: 'Error fetching personal foods' }); }
});

// Save a food to personal library (or increment timesUsed if already exists)
// Body: { name, calories, protein, carbs, fat, servingSize?, servingUnit? }
app.post('/api/personal-foods', authenticateToken, async (req, res) => {
    try {
        const { name, calories, protein, carbs, fat, servingSize, servingUnit, state } = req.body;
        if (!name) return res.status(400).json({ message: 'Se requiere el nombre del alimento.' });

        const food = await PersonalFoodLibrary.findOneAndUpdate(
            { clientId: req.user.id, name },
            {
                $set: {
                    calories: Number(calories) || 0,
                    protein: Number(protein) || 0,
                    carbs: Number(carbs) || 0,
                    fat: Number(fat) || 0,
                    servingSize: Number(servingSize) || 100,
                    servingUnit: servingUnit || 'g',
                    state: cleanFoodState(state),
                    updatedAt: new Date()
                },
                $inc: { timesUsed: 1 }
            },
            { new: true, upsert: true }
        );
        res.status(201).json(food);
    } catch (e) { res.status(500).json({ message: 'Error saving personal food' }); }
});

// Edit a personal food entry
// Body: { name?, calories?, protein?, carbs?, fat?, servingSize?, servingUnit? }
app.put('/api/personal-foods/:id', authenticateToken, async (req, res) => {
    try {
        const food = await PersonalFoodLibrary.findById(req.params.id);
        if (!food) return res.status(404).json({ message: 'Alimento no encontrado' });
        if (food.clientId.toString() !== req.user.id) return res.status(403).json({ message: 'Forbidden' });

        const { name, calories, protein, carbs, fat, servingSize, servingUnit, state } = req.body;
        const updateFields = {};
        if (name !== undefined) updateFields.name = name;
        if (state !== undefined) updateFields.state = cleanFoodState(state);
        if (calories !== undefined) updateFields.calories = Number(calories);
        if (protein !== undefined) updateFields.protein = Number(protein);
        if (carbs !== undefined) updateFields.carbs = Number(carbs);
        if (fat !== undefined) updateFields.fat = Number(fat);
        if (servingSize !== undefined) updateFields.servingSize = Number(servingSize);
        if (servingUnit !== undefined) updateFields.servingUnit = servingUnit;
        updateFields.updatedAt = new Date();

        const updated = await PersonalFoodLibrary.findByIdAndUpdate(
            req.params.id,
            { $set: updateFields },
            { new: true }
        );
        res.json(updated);
    } catch (e) { res.status(500).json({ message: 'Error updating personal food' }); }
});

// Delete a personal food entry
app.delete('/api/personal-foods/:id', authenticateToken, async (req, res) => {
    try {
        const food = await PersonalFoodLibrary.findById(req.params.id);
        if (!food) return res.status(404).json({ message: 'Alimento no encontrado' });
        if (food.clientId.toString() !== req.user.id) return res.status(403).json({ message: 'Forbidden' });

        await PersonalFoodLibrary.findByIdAndDelete(req.params.id);
        res.json({ message: 'Deleted' });
    } catch (e) { res.status(500).json({ message: 'Error deleting personal food' }); }
});

// Submit a personal food to the community library
// Updates FoodLibrary (dedup by nameNorm, increment timesUsed if exists) and marks as submitted
app.post('/api/personal-foods/:id/submit-community', authenticateToken, async (req, res) => {
    try {
        const food = await PersonalFoodLibrary.findById(req.params.id);
        if (!food) return res.status(404).json({ message: 'Alimento no encontrado' });
        if (food.clientId.toString() !== req.user.id) return res.status(403).json({ message: 'Forbidden' });

        // Goes through the SAME guard as every other write to the shared library:
        // a client may contribute a food nobody has yet, but may not silently change
        // the numbers on one that already exists. `changed` tells the caller which
        // happened, so the UI does not claim a contribution that was only counted.
        const r = await upsertSharedFood({
            name: food.name,
            calories: food.calories, protein: food.protein, carbs: food.carbs, fat: food.fat,
            // The personal food's numbers are FOR servingSize servingUnit; share that too,
            // or the community copy would be read back as "per 100 g".
            servingAmount: food.servingSize, servingUnit: food.servingUnit,
        }, await isSuperadmin(req));
        const communityFood = { _id: r.id };

        // Mark personal food as submitted
        food.submittedToCommunity = true;
        food.communityFoodId = communityFood._id;
        await food.save();

        res.json({ ok: true, communityFoodId: communityFood._id, created: r.created, changed: r.changed });
    } catch (e) { res.status(500).json({ message: 'Error submitting to community library' }); }
});

// ==========================================================================
// --- PROTECTED: Payments / Invoices ---
// ==========================================================================

// ── Money input validation ───────────────────────────────────────────────────
// One place, because both the manual-invoice route and the Stripe checkout route
// take a caller-supplied amount and both were accepting anything Number() would
// swallow — including negatives, zero, NaN and values that overflow Stripe.
const MAX_INVOICE_USD = 50000;   // a sanity bound, not a limit anyone legitimately hits
const parseAmountUSD = (raw) => {
    const n = Number(raw);
    if (!Number.isFinite(n))  return { ok: false, message: 'El monto no es un número válido.' };
    if (n <= 0)               return { ok: false, message: 'El monto debe ser mayor que cero.' };
    if (n > MAX_INVOICE_USD)  return { ok: false, message: `El monto no puede exceder $${MAX_INVOICE_USD.toLocaleString()}.` };
    // Round to cents. A stray 99.999 would otherwise be stored as-is and become
    // 10000 cents at Stripe — a silent one-cent discrepancy per invoice.
    const cents = Math.round(n * 100);
    if (cents < 1) return { ok: false, message: 'El monto debe ser al menos $0.01.' };
    return { ok: true, amount: cents / 100 };
};

// GET all payments for the trainer (with client name populated)
app.get('/api/payments', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const payments = await Payment.find({ trainerId: req.user.id })
            .sort({ dueDate: -1 })
            .limit(1000)
            .lean();
        // Attach client name to each record
        const clientIds = [...new Set(payments.map(p => p.clientId.toString()))];
        const clients = await User.find({ _id: { $in: clientIds } }).select('name lastName').lean();
        const clientMap = {};
        clients.forEach(c => { clientMap[c._id.toString()] = `${c.name} ${c.lastName || ''}`.trim(); });
        // A client who deleted their account is no longer in `clients`, so the
        // name comes from the snapshot taken at deletion rather than reading
        // 'Cliente' on every historical invoice they ever paid.
        const populated = payments.map(p => ({
            ...p,
            clientName: clientMap[p.clientId.toString()] || p.clientNameSnapshot || 'Cliente',
        }));
        res.json(populated);
    } catch (e) { res.status(500).json({ message: 'Error fetching payments' }); }
});

// GET payments for a specific client
app.get('/api/payments/client/:clientId', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const payments = await Payment.find({ clientId: req.params.clientId, trainerId: req.user.id })
            .sort({ dueDate: -1 }).limit(500).lean();
        res.json(payments);
    } catch (e) { res.status(500).json({ message: 'Error fetching client payments' }); }
});

// A client reads their OWN invoices (for the mobile/client app).
app.get('/api/payments/mine', authenticateToken, async (req, res) => {
    try {
        const payments = await Payment.find({ clientId: req.user.id }).sort({ dueDate: -1 }).limit(500).lean();
        res.json(payments);
    } catch (e) { res.status(500).json({ message: 'Error fetching payments' }); }
});

// POST create a new invoice
app.post('/api/payments', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const { clientId, amount, periodLabel, dueDate, notes } = req.body;
        if (!clientId || amount === undefined || !dueDate) {
            return res.status(400).json({ message: 'clientId, amount y dueDate son requeridos' });
        }
        // S2 — the invoice must be for one of YOUR clients. Without this a trainer
        // could bill another trainer's client, and that client would see the
        // invoice in their own /api/payments/mine feed.
        if (!mongoose.isValidObjectId(clientId)) return res.status(400).json({ message: 'Cliente inválido.' });
        if (!(await canTouchClient(req, clientId))) return res.status(403).json({ message: 'Forbidden' });

        // S3 — reject negative, zero, NaN and absurd amounts.
        const money = parseAmountUSD(amount);
        if (!money.ok) return res.status(400).json({ message: money.message });

        const payment = new Payment({
            clientId, trainerId: req.user.id,
            amount: money.amount, periodLabel: periodLabel || '', dueDate, notes: notes || ''
        });
        await payment.save();
        res.status(201).json(payment);
    } catch (e) { res.status(500).json({ message: 'Error creating payment' }); }
});

// PATCH update a payment (mark paid, change status, record method)
app.patch('/api/payments/:id', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const allowed = ['status', 'method', 'paidDate', 'amount', 'dueDate', 'periodLabel', 'notes'];
        const updates = {};
        for (const key of allowed) { if (req.body[key] !== undefined) updates[key] = req.body[key]; }
        // Editing an invoice obeys the same money rules as creating one — otherwise
        // the validation on POST is trivially bypassed with a PATCH.
        if (updates.amount !== undefined) {
            const money = parseAmountUSD(updates.amount);
            if (!money.ok) return res.status(400).json({ message: money.message });
            updates.amount = money.amount;
        }
        // Auto-set paidDate when marking paid
        if (updates.status === 'paid' && !updates.paidDate) {
            updates.paidDate = new Date().toISOString().split('T')[0];
        }
        // Clear paidDate when un-marking
        if (updates.status && updates.status !== 'paid') updates.paidDate = null;

        const payment = await Payment.findOneAndUpdate(
            { _id: req.params.id, trainerId: req.user.id },
            { $set: updates },
            { new: true }
        );
        if (!payment) return res.status(404).json({ message: 'Payment not found' });
        res.json(payment);
    } catch (e) { res.status(500).json({ message: 'Error updating payment' }); }
});

// DELETE a payment record
app.delete('/api/payments/:id', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const deleted = await Payment.findOneAndDelete({ _id: req.params.id, trainerId: req.user.id });
        if (!deleted) return res.status(404).json({ message: 'Payment not found' });
        res.json({ message: 'Deleted' });
    } catch (e) { res.status(500).json({ message: 'Error deleting payment' }); }
});

// POST send invoice email to client
app.post('/api/payments/:id/invoice', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const payment = await Payment.findOne({ _id: req.params.id, trainerId: req.user.id });
        if (!payment) return res.status(404).json({ message: 'Payment not found' });

        const client  = await User.findById(payment.clientId).select('name lastName email');
        const trainer = await User.findById(req.user.id).select('name lastName email paymentHandles');
        if (!client) return res.status(404).json({ message: 'Client not found' });

        const handles = trainer.paymentHandles || {};
        const amount  = Number(payment.amount).toFixed(2);
        const period  = payment.periodLabel || payment.dueDate;
        const due     = payment.dueDate;
        const trainerName = `${trainer.name} ${trainer.lastName || ''}`.trim();

        // Build payment method links
        const payLinks = [];
        // The commercial (Business) account wins when it exists; the personal handle
        // is the fallback, so invoices keep working during the switch-over.
        const athHandle = (handles.athMovilBusiness || handles.athMovil || '').trim();
        const athPhone  = (handles.athMovilPhone || '').trim();
        if (athHandle) payLinks.push(`
            <tr>
                <td style="padding:12px 16px;border-bottom:1px solid #333;">
                    <strong style="color:#FFDB89;">ATH Móvil</strong><br>
                    <span style="color:#ccc;">Busca <strong>${athHandle}</strong> en ATH Móvil y envía $${amount}</span>
                    ${athPhone ? `<br><span style="color:#888;font-size:13px;">o al teléfono <strong>${athPhone}</strong></span>` : ''}
                </td>
            </tr>`);
        if (handles.venmo) payLinks.push(`
            <tr>
                <td style="padding:12px 16px;border-bottom:1px solid #333;">
                    <strong style="color:#FFDB89;">Venmo</strong><br>
                    <a href="https://venmo.com/${handles.venmo}?txn=pay&amount=${amount}&note=${encodeURIComponent(period)}"
                       style="color:#3b82f6;">Pagar @${handles.venmo} en Venmo →</a>
                </td>
            </tr>`);
        if (handles.paypal) payLinks.push(`
            <tr>
                <td style="padding:12px 16px;border-bottom:1px solid #333;">
                    <strong style="color:#FFDB89;">PayPal</strong><br>
                    <a href="https://paypal.me/${handles.paypal}/${amount}"
                       style="color:#3b82f6;">Pagar con PayPal →</a>
                </td>
            </tr>`);

        const paySection = payLinks.length
            ? `<table style="width:100%;border-collapse:collapse;border:1px solid #333;border-radius:8px;overflow:hidden;margin-top:20px;">${payLinks.join('')}</table>`
            : `<p style="color:#aaa;">Contacta a tu entrenador para coordinar el pago.</p>`;

        const mailOptions = {
            // Send from the verified Resend domain (a gmail.com "from" would be rejected);
            // the trainer's address goes in reply-to so the client's replies reach them.
            from: `"${trainerName}" <noreply@fitbysuarez.com>`,
            replyTo: process.env.GMAIL_USER || undefined,
            to: client.email,
            subject: `Factura de entrenamiento — ${period}`,
            html: `
            <div style="font-family:sans-serif;max-width:520px;margin:0 auto;background:#1a1a1a;border-radius:12px;overflow:hidden;">
                <div style="background:#030303;padding:28px 32px;border-bottom:2px solid #FFDB89;">
                    <h1 style="margin:0;color:#FFDB89;font-size:22px;">FitBySuarez</h1>
                    <p style="margin:4px 0 0;color:#aaa;font-size:13px;">Factura de entrenamiento</p>
                </div>
                <div style="padding:28px 32px;">
                    <p style="color:#e5e5e5;font-size:15px;margin:0 0 20px;">Hola <strong>${client.name}</strong>,</p>
                    <p style="color:#aaa;font-size:14px;margin:0 0 24px;">
                        Aquí tienes el resumen de tu factura de entrenamiento para el período <strong style="color:#FFDB89;">${period}</strong>.
                    </p>

                    <div style="background:#2a2a2a;border-radius:10px;padding:20px 24px;margin-bottom:24px;">
                        <div style="display:flex;justify-content:space-between;margin-bottom:10px;">
                            <span style="color:#aaa;font-size:13px;">Período</span>
                            <span style="color:#e5e5e5;font-weight:600;">${period}</span>
                        </div>
                        <div style="display:flex;justify-content:space-between;margin-bottom:10px;">
                            <span style="color:#aaa;font-size:13px;">Fecha límite de pago</span>
                            <span style="color:#e5e5e5;font-weight:600;">${due}</span>
                        </div>
                        <div style="display:flex;justify-content:space-between;padding-top:12px;border-top:1px solid #444;">
                            <span style="color:#FFDB89;font-size:16px;font-weight:700;">Total</span>
                            <span style="color:#FFDB89;font-size:22px;font-weight:900;">$${amount}</span>
                        </div>
                    </div>

                    <h3 style="color:#FFDB89;font-size:14px;font-weight:700;margin:0 0 8px;text-transform:uppercase;letter-spacing:.05em;">Métodos de pago</h3>
                    ${paySection}
                    ${payment.notes ? `<p style="color:#aaa;font-size:13px;margin-top:20px;padding:12px 16px;background:#2a2a2a;border-radius:8px;"><strong style="color:#FFDB89;">Notas:</strong> ${payment.notes}</p>` : ''}

                    <p style="color:#666;font-size:12px;margin-top:32px;padding-top:16px;border-top:1px solid #333;">
                        Este correo fue enviado por ${trainerName} a través de FitBySuarez.<br>
                        Cualquier pregunta, responde a este correo.
                    </p>
                </div>
            </div>`
        };

        await sendEmail(mailOptions);
        res.json({ message: 'Invoice sent' });
    } catch (e) {
        console.error('Invoice email error:', e);
        res.status(500).json({ message: 'Error sending invoice email' });
    }
});

// ==========================================================================
// --- PROTECTED: Progress Photos ---
// ==========================================================================

app.get('/api/progress-photos/:clientId', authenticateToken, async (req, res) => {
    if (!assertOwnership(req, res, req.params.clientId)) return;
    try {
        const photos = await ProgressPhoto.find({ clientId: req.params.clientId }).sort({ date: -1 }).limit(50);

        // Build fresh CDN URLs for photos that have a cloudinaryPublicId.
        // New photos use 'upload' type (public CDN, no signing needed).
        // Legacy 'authenticated' photos are handled by getPhotoUrl too — Cloudinary
        // serves them at the public URL once the resource type is 'upload' on new uploads.
        const withUrls = photos.map(p => {
            const obj = p.toObject();
            if (obj.cloudinaryPublicId) {
                obj.imageData = getPhotoUrl(obj.cloudinaryPublicId);
            }
            return obj;
        });

        res.json(withUrls);
    } catch (e) { res.status(500).json({ message: 'Error fetching progress photos' }); }
});

app.post('/api/progress-photos', authenticateToken, photoUpload.single('photo'), async (req, res) => {
    if (!assertOwnership(req, res, req.body.clientId)) return;
    try {
        const { clientId, date, notes, category } = req.body;
        if (!req.file) return res.status(400).json({ message: 'No se recibió ninguna imagen.' });

        // Upload buffer to Cloudinary as a public asset (upload type).
        // Privacy is maintained because the public_id is random and access to the
        // URL list requires server authentication.
        const result = await uploadToCloudinary(req.file.buffer, {
            folder: 'fitbysuarez/progress-photos',
            type:   'upload',
            transformation: [{ quality: 'auto', fetch_format: 'auto', width: 1200, crop: 'limit' }]
        });

        const photo = new ProgressPhoto({
            clientId,
            date,
            notes,
            category,
            imageData:          result.secure_url,
            cloudinaryPublicId: result.public_id
        });
        await photo.save();

        // Notify trainer when client uploads progress photo
        if (req.user.role === 'client') {
            const client = await User.findById(clientId);
            if (client) {
                await createNotification({
                    clientId: client._id,
                    clientName: `${client.name} ${client.lastName || ''}`.trim(),
                    type: 'progress_photos',
                    title: `subió una foto de progreso`,
                    message: `Categoría: ${category || 'general'} - ${date}`,
                    data: { date, category }
                });
            }
        }

        res.json(photo);
    } catch (e) {
        console.error('Error saving progress photo:', e.message, e.http_code || '');
        const msg = e.http_code === 401
            ? 'Error de autenticación con el servicio de imágenes. Contacta al administrador.'
            : (e.message || 'Error saving progress photo');
        res.status(500).json({ message: msg });
    }
});

app.delete('/api/progress-photos/:id', authenticateToken, async (req, res) => {
    try {
        const photo = await ProgressPhoto.findById(req.params.id);
        if (!photo) return res.status(404).json({ message: 'Photo not found' });

        // Clients may only delete their own photos; trainers/admins may delete any
        if (req.user.role === 'client' && String(req.user.id) !== String(photo.clientId)) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        // Remove from Cloudinary if we have a public_id (new photos always will; legacy base64 photos won't)
        if (photo.cloudinaryPublicId) {
            await cloudinary.uploader.destroy(photo.cloudinaryPublicId, {
                type:       'upload',
                invalidate: true,
            });
        }

        await ProgressPhoto.findByIdAndDelete(req.params.id);
        res.json({ message: 'Photo deleted' });
    } catch (e) { res.status(500).json({ message: 'Error deleting photo' }); }
});

// ==========================================================================
// --- PROTECTED: Food Search (USDA FoodData Central + local fallback) ---
// ==========================================================================

// Curated local database for instant fallback when API is unavailable
// Values are per 100g unless noted. Serving size in grams.
const LOCAL_FOODS = [
    // Proteins
    // ── Weighed raw, or weighed cooked? ──────────────────────────────────
    // The same cut is two different foods. A chicken breast sheds about a
    // quarter of its weight as water on the grill, so 100 g of it is 120 kcal
    // raw and 165 kcal cooked — log one as the other and a client's biggest
    // protein is off by a third. Most people weigh cooked; some were taught to
    // weigh raw. So both rows exist, each says which it is in its own name,
    // and nobody has to convert anything.
    //
    // Every number with an fdc id beside it is that row of USDA FoodData
    // Central (Foundation / SR Legacy), so the next person can recheck it
    // instead of trusting it. The three without an id are older curated rows
    // whose numbers are left exactly as they were.
    //
    // `state: 'na'` is for the foods the question does not apply to: a can of
    // tuna and a slice of deli ham are already what they are.
    { name: 'Huevo entero',          brand: null, serving: 50,  cal100: 155, p100: 13.0, c100: 1.1,  f100: 11.0, state: 'na' },
    { name: 'Huevo (clara)',         brand: null, serving: 33,  cal100: 52,  p100: 11.0, c100: 0.7,  f100: 0.2,  state: 'na' },
    { name: 'Huevo (yema)',          brand: null, serving: 17,  cal100: 322, p100: 15.9, c100: 3.6,  f100: 26.5, state: 'na' },
    { name: 'Pechuga de pollo (cocida)',   brand: null, serving: 100, cal100: 165, p100: 31.0, c100: 0.0,  f100: 3.6  }, // fdc 171477
    { name: 'Pechuga de pollo (cruda)',    brand: null, serving: 100, cal100: 120, p100: 22.5, c100: 0.0,  f100: 2.6  }, // fdc 171077
    { name: 'Muslo de pollo (cocido)',     brand: null, serving: 100, cal100: 179, p100: 24.8, c100: 0.0,  f100: 8.2  }, // fdc 172388
    { name: 'Muslo de pollo (crudo)',      brand: null, serving: 100, cal100: 121, p100: 19.7, c100: 0.0,  f100: 4.1  }, // fdc 173627
    { name: 'Pollo molido (crudo)',        brand: null, serving: 100, cal100: 143, p100: 17.4, c100: 0.0,  f100: 8.1  }, // fdc 171116
    { name: 'Pollo molido (cocido)',       brand: null, serving: 100, cal100: 189, p100: 23.3, c100: 0.0,  f100: 10.9 }, // fdc 171117
    { name: 'Carne molida 80/20 (cruda)',  brand: null, serving: 100, cal100: 254, p100: 17.2, c100: 0.0,  f100: 20.0 }, // fdc 174036
    { name: 'Carne molida 80/20 (cocida)', brand: null, serving: 100, cal100: 272, p100: 27.0, c100: 0.0,  f100: 17.4 }, // fdc 171799
    { name: 'Carne molida 90/10 (cruda)',  brand: null, serving: 100, cal100: 176, p100: 20.0, c100: 0.0,  f100: 10.0 }, // fdc 174030
    { name: 'Carne molida 90/10 (cocida)', brand: null, serving: 100, cal100: 230, p100: 28.4, c100: 0.0,  f100: 12.0 }, // fdc 171794
    { name: 'Salmón (crudo)',             brand: null, serving: 100, cal100: 208, p100: 20.4, c100: 0.0,  f100: 13.4 }, // fdc 175167
    { name: 'Salmón (cocido)',            brand: null, serving: 100, cal100: 206, p100: 22.1, c100: 0.0,  f100: 12.4 }, // fdc 175168
    { name: 'Atún en agua',          brand: null, serving: 85,  cal100: 116, p100: 26.0, c100: 0.0,  f100: 1.0,  state: 'na' },
    { name: 'Camarones (cocidos)',         brand: null, serving: 100, cal100: 99,  p100: 24.0, c100: 0.2,  f100: 0.3  }, // fdc 175180
    { name: 'Camarones (crudos)',          brand: null, serving: 100, cal100: 85,  p100: 20.1, c100: 0.0,  f100: 0.5  }, // fdc 175179
    { name: 'Jamón de pavo',         brand: null, serving: 56,  cal100: 107, p100: 16.0, c100: 2.0,  f100: 3.0,  state: 'na' },
    { name: 'Jamón de cerdo',        brand: null, serving: 56,  cal100: 163, p100: 14.0, c100: 3.0,  f100: 10.0, state: 'na' },
    { name: 'Tocino / Bacon (cocido)',     brand: null, serving: 28,  cal100: 541, p100: 37.0, c100: 1.4,  f100: 42.0 },
    { name: 'Tocino / Bacon (crudo)',      brand: null, serving: 28,  cal100: 393, p100: 13.7, c100: 0.0,  f100: 37.1 }, // fdc 168277
    { name: 'Tilapia (cocida)',            brand: null, serving: 100, cal100: 128, p100: 26.0, c100: 0.0,  f100: 2.7  }, // fdc 175177
    { name: 'Tilapia (cruda)',             brand: null, serving: 100, cal100: 96,  p100: 20.1, c100: 0.0,  f100: 1.7  }, // fdc 175176
    { name: 'Pavo molido (crudo)',         brand: null, serving: 100, cal100: 189, p100: 19.0, c100: 0.0,  f100: 11.8 },
    { name: 'Pavo molido (cocido)',        brand: null, serving: 100, cal100: 203, p100: 27.4, c100: 0.0,  f100: 10.4 }, // fdc 171506
    // Dairy
    { name: 'Leche entera',          brand: null, serving: 240, cal100: 61,  p100: 3.2,  c100: 4.8,  f100: 3.3  },
    { name: 'Leche descremada',      brand: null, serving: 240, cal100: 35,  p100: 3.4,  c100: 5.0,  f100: 0.1  },
    { name: 'Yogurt griego (0%)',    brand: null, serving: 170, cal100: 59,  p100: 10.0, c100: 3.6,  f100: 0.4  },
    { name: 'Yogurt griego (2%)',    brand: null, serving: 170, cal100: 73,  p100: 9.0,  c100: 4.0,  f100: 2.0  },
    { name: 'Queso cheddar',         brand: null, serving: 28,  cal100: 403, p100: 25.0, c100: 1.3,  f100: 33.0 },
    { name: 'Queso cottage',         brand: null, serving: 113, cal100: 98,  p100: 11.0, c100: 3.4,  f100: 4.3  },
    { name: 'Queso mozzarella',      brand: null, serving: 28,  cal100: 280, p100: 28.0, c100: 2.2,  f100: 17.0 },
    { name: 'Mantequilla',          brand: null, serving: 14,  cal100: 717, p100: 0.9,  c100: 0.1,  f100: 81.0 },
    // Grains / Carbs
    { name: 'Arroz blanco (cocido)', brand: null, serving: 186, cal100: 130, p100: 2.7,  c100: 28.0, f100: 0.3  },
    { name: 'Arroz integral (cocido)',brand: null, serving: 195,cal100: 111, p100: 2.6,  c100: 23.0, f100: 0.9  },
    { name: 'Avena (cruda)',         brand: null, serving: 40,  cal100: 389, p100: 16.9, c100: 66.0, f100: 6.9  },
    { name: 'Pan blanco',            brand: null, serving: 28,  cal100: 265, p100: 9.0,  c100: 49.0, f100: 3.2  },
    { name: 'Pan integral',          brand: null, serving: 28,  cal100: 247, p100: 13.0, c100: 41.0, f100: 3.4  },
    { name: 'Pasta (cocida)',        brand: null, serving: 140, cal100: 131, p100: 5.0,  c100: 25.0, f100: 1.1  },
    { name: 'Papa / Patata',         brand: null, serving: 150, cal100: 77,  p100: 2.0,  c100: 17.0, f100: 0.1, state: 'seco'  },
    { name: 'Papa / Patata (hervida)', brand: null, serving: 150, cal100: 86,  p100: 1.7,  c100: 20.0, f100: 0.1 }, // fdc 170440
    { name: 'Camote / Batata',       brand: null, serving: 130, cal100: 86,  p100: 1.6,  c100: 20.0, f100: 0.1, state: 'seco'  },
    { name: 'Camote / Batata (hervido)', brand: null, serving: 130, cal100: 76, p100: 1.4,  c100: 17.7, f100: 0.1 }, // fdc 168484
    { name: 'Tortilla de maíz',      brand: null, serving: 28,  cal100: 218, p100: 5.7,  c100: 46.0, f100: 2.5  },
    { name: 'Tortilla de harina',    brand: null, serving: 45,  cal100: 309, p100: 8.0,  c100: 55.0, f100: 7.5  },
    { name: 'Quinoa (cocida)',       brand: null, serving: 185, cal100: 120, p100: 4.4,  c100: 21.3, f100: 1.9  },
    // Fats
    { name: 'Aceite de oliva',       brand: null, serving: 14,  cal100: 884, p100: 0.0,  c100: 0.0,  f100: 100.0},
    { name: 'Aguacate / Palta',      brand: null, serving: 150, cal100: 160, p100: 2.0,  c100: 9.0,  f100: 15.0 },
    { name: 'Almendras',            brand: null, serving: 28,  cal100: 579, p100: 21.0, c100: 22.0, f100: 50.0 },
    { name: 'Maní / Cacahuate',      brand: null, serving: 28,  cal100: 567, p100: 26.0, c100: 16.0, f100: 49.0 },
    { name: 'Mantequilla de maní',   brand: null, serving: 32,  cal100: 588, p100: 25.0, c100: 20.0, f100: 50.0 },
    { name: 'Nueces',               brand: null, serving: 28,  cal100: 654, p100: 15.0, c100: 14.0, f100: 65.0 },
    { name: 'Aceite de coco',        brand: null, serving: 14,  cal100: 862, p100: 0.0,  c100: 0.0,  f100: 100.0},
    // Vegetables
    { name: 'Brócoli',              brand: null, serving: 91,  cal100: 34,  p100: 2.8,  c100: 7.0,  f100: 0.4, state: 'na'  },
    { name: 'Espinaca',             brand: null, serving: 30,  cal100: 23,  p100: 2.9,  c100: 3.6,  f100: 0.4, state: 'na'  },
    { name: 'Lechuga romana',        brand: null, serving: 85,  cal100: 17,  p100: 1.2,  c100: 3.3,  f100: 0.3  },
    { name: 'Pepino',               brand: null, serving: 120, cal100: 15,  p100: 0.7,  c100: 3.6,  f100: 0.1  },
    { name: 'Tomate',               brand: null, serving: 123, cal100: 18,  p100: 0.9,  c100: 3.9,  f100: 0.2  },
    { name: 'Zanahoria',            brand: null, serving: 61,  cal100: 41,  p100: 0.9,  c100: 10.0, f100: 0.2  },
    { name: 'Cebolla',              brand: null, serving: 110, cal100: 40,  p100: 1.1,  c100: 9.3,  f100: 0.1  },
    { name: 'Ajo',                  brand: null, serving: 3,   cal100: 149, p100: 6.4,  c100: 33.0, f100: 0.5  },
    { name: 'Maíz (grano)',          brand: null, serving: 154, cal100: 86,  p100: 3.3,  c100: 19.0, f100: 1.4  },
    { name: 'Frijoles negros (cocidos)',brand:null,serving:172,cal100: 132, p100: 8.9,  c100: 24.0, f100: 0.5  },
    { name: 'Lentejas (cocidas)',    brand: null, serving: 198, cal100: 116, p100: 9.0,  c100: 20.0, f100: 0.4  },
    // Fruits
    { name: 'Manzana',              brand: null, serving: 182, cal100: 52,  p100: 0.3,  c100: 14.0, f100: 0.2  },
    { name: 'Banana / Plátano',      brand: null, serving: 118, cal100: 89,  p100: 1.1,  c100: 23.0, f100: 0.3, state: 'na'  },
    { name: 'Naranja',              brand: null, serving: 131, cal100: 47,  p100: 0.9,  c100: 12.0, f100: 0.1  },
    { name: 'Mango',                brand: null, serving: 165, cal100: 60,  p100: 0.8,  c100: 15.0, f100: 0.4  },
    { name: 'Fresas / Frutillas',    brand: null, serving: 152, cal100: 32,  p100: 0.7,  c100: 7.7,  f100: 0.3  },
    { name: 'Arándanos',            brand: null, serving: 148, cal100: 57,  p100: 0.7,  c100: 14.5, f100: 0.3  },
    { name: 'Piña',                 brand: null, serving: 165, cal100: 50,  p100: 0.5,  c100: 13.0, f100: 0.1  },
    // Supplements / Shakes
    { name: 'Proteína en polvo (whey)',brand:null, serving: 30, cal100: 367, p100: 80.0, c100: 10.0, f100: 5.0  },
    { name: 'Proteína en polvo (planta)',brand:null,serving:30, cal100: 350, p100: 70.0, c100: 15.0, f100: 7.0  },
    // Common prepared
    { name: 'Huevos revueltos',      brand: null, serving: 100, cal100: 149, p100: 10.1, c100: 1.6,  f100: 11.0 },
    { name: 'Pechuga a la plancha',  brand: null, serving: 100, cal100: 165, p100: 31.0, c100: 0.0,  f100: 3.6  },
    // Beverages (serving = typical portion in ml)
    { name: 'Café negro',            brand: null, serving: 240, cal100: 1,   p100: 0.1,  c100: 0.0,  f100: 0.0  },
    { name: 'Café americano',        brand: null, serving: 240, cal100: 1,   p100: 0.1,  c100: 0.0,  f100: 0.0  },
    { name: 'Café espresso',         brand: null, serving: 30,  cal100: 9,   p100: 0.6,  c100: 0.0,  f100: 0.2  },
    { name: 'Café con leche',        brand: null, serving: 240, cal100: 40,  p100: 2.0,  c100: 3.5,  f100: 1.5  },
    { name: 'Café latte',            brand: null, serving: 360, cal100: 42,  p100: 2.5,  c100: 4.5,  f100: 1.5  },
    { name: 'Café capuchino',        brand: null, serving: 180, cal100: 40,  p100: 2.5,  c100: 4.0,  f100: 1.5  },
    { name: 'Té negro (sin azúcar)', brand: null, serving: 240, cal100: 1,   p100: 0.0,  c100: 0.3,  f100: 0.0  },
    { name: 'Té verde (sin azúcar)', brand: null, serving: 240, cal100: 1,   p100: 0.0,  c100: 0.3,  f100: 0.0  },
    { name: 'Agua',                  brand: null, serving: 240, cal100: 0,   p100: 0.0,  c100: 0.0,  f100: 0.0  },
    { name: 'Jugo de naranja',       brand: null, serving: 240, cal100: 45,  p100: 0.7,  c100: 10.4, f100: 0.2  },
    { name: 'Jugo de manzana',       brand: null, serving: 240, cal100: 46,  p100: 0.1,  c100: 11.4, f100: 0.1  },
    { name: 'Refresco / Soda',       brand: null, serving: 355, cal100: 40,  p100: 0.0,  c100: 10.6, f100: 0.0  },
    { name: 'Refresco light / Diet', brand: null, serving: 355, cal100: 0,   p100: 0.0,  c100: 0.0,  f100: 0.0  },
    { name: 'Bebida energética',     brand: null, serving: 250, cal100: 45,  p100: 0.0,  c100: 11.3, f100: 0.0  },
    { name: 'Leche de almendra',     brand: null, serving: 240, cal100: 15,  p100: 0.6,  c100: 0.6,  f100: 1.1  },
    { name: 'Leche de avena',        brand: null, serving: 240, cal100: 40,  p100: 1.0,  c100: 7.0,  f100: 1.5, state: 'na'  },
    { name: 'Proteína shake (preparado)',brand:null,serving:330,cal100: 52,  p100: 9.0,  c100: 2.5,  f100: 1.0  },
    // Caribbean / Puerto Rican staples
    { name: 'Plátano maduro',           brand: null, serving: 100, cal100: 122, p100: 1.3,  c100: 31.9, f100: 0.4, state: 'seco'  },
    { name: 'Plátano maduro (al horno)', brand: null, serving: 100, cal100: 155, p100: 1.5,  c100: 41.4, f100: 0.2 }, // fdc 169131
    { name: 'Plátano verde',            brand: null, serving: 100, cal100: 116, p100: 1.3,  c100: 31.2, f100: 0.2, state: 'seco'  },
    { name: 'Plátano verde (hervido)',  brand: null, serving: 100, cal100: 121, p100: 1.1,  c100: 29.2, f100: 0.1 }, // fdc 168216
    { name: 'Yuca cocida',              brand: null, serving: 100, cal100: 112, p100: 0.7,  c100: 26.8, f100: 0.3  },
    { name: 'Yautía cocida',            brand: null, serving: 100, cal100: 98,  p100: 1.4,  c100: 23.0, f100: 0.1  },
    { name: 'Malanga cocida',           brand: null, serving: 100, cal100: 112, p100: 1.5,  c100: 26.5, f100: 0.2  },
    { name: 'Calabaza tropical',        brand: null, serving: 116, cal100: 26,  p100: 1.0,  c100: 6.5,  f100: 0.1  },
    { name: 'Panapén / Pan de fruta',   brand: null, serving: 100, cal100: 103, p100: 1.1,  c100: 27.1, f100: 0.2  },
    { name: 'Gandules cocidos',         brand: null, serving: 164, cal100: 143, p100: 9.0,  c100: 25.0, f100: 1.9  },
    { name: 'Habichuelas rosadas',      brand: null, serving: 172, cal100: 130, p100: 8.5,  c100: 23.6, f100: 0.5, state: 'cocido'  },
    { name: 'Habichuelas negras',       brand: null, serving: 172, cal100: 132, p100: 8.9,  c100: 24.0, f100: 0.5, state: 'cocido'  },
    { name: 'Guayaba',                  brand: null, serving: 55,  cal100: 68,  p100: 2.6,  c100: 14.3, f100: 1.0  },
    { name: 'Guanábana / Soursop',      brand: null, serving: 100, cal100: 66,  p100: 1.0,  c100: 16.8, f100: 0.3  },
    { name: 'Mamey sapote',             brand: null, serving: 175, cal100: 83,  p100: 1.1,  c100: 19.9, f100: 0.5  },
    { name: 'Acerola',                  brand: null, serving: 75,  cal100: 32,  p100: 0.4,  c100: 7.7,  f100: 0.3  },
    // Vegetables (missing from list)
    { name: 'Espárragos',               brand: null, serving: 90,  cal100: 20,  p100: 2.2,  c100: 3.9,  f100: 0.1  },
    { name: 'Coliflor',                 brand: null, serving: 100, cal100: 25,  p100: 1.9,  c100: 5.0,  f100: 0.3  },
    { name: 'Repollo / Col',            brand: null, serving: 90,  cal100: 25,  p100: 1.3,  c100: 5.8,  f100: 0.1, state: 'na'  },
    { name: 'Remolacha',                brand: null, serving: 136, cal100: 43,  p100: 1.6,  c100: 9.6,  f100: 0.2  },
    { name: 'Pimientos / Ají dulce',    brand: null, serving: 119, cal100: 20,  p100: 0.9,  c100: 4.6,  f100: 0.2  },
    { name: 'Berenjenas',               brand: null, serving: 82,  cal100: 25,  p100: 1.0,  c100: 5.9,  f100: 0.2  },
    { name: 'Kale / Col rizada',        brand: null, serving: 67,  cal100: 35,  p100: 2.9,  c100: 4.4,  f100: 1.5, state: 'na'  },
    { name: 'Setas / Hongos',           brand: null, serving: 96,  cal100: 22,  p100: 3.1,  c100: 3.3,  f100: 0.3, state: 'seco'  },
    { name: 'Setas / Hongos (cocidos)', brand: null, serving: 96,  cal100: 28,  p100: 2.2,  c100: 5.3,  f100: 0.5 }, // fdc 169252
    { name: 'Apio (celery)',            brand: null, serving: 80,  cal100: 16,  p100: 0.7,  c100: 3.0,  f100: 0.2  },
    // Fruits (missing from list)
    { name: 'Melocotón / Durazno',      brand: null, serving: 150, cal100: 39,  p100: 0.9,  c100: 9.5,  f100: 0.3  },
    { name: 'Cerezas',                  brand: null, serving: 138, cal100: 50,  p100: 1.0,  c100: 12.2, f100: 0.3  },
    { name: 'Frambuesas',               brand: null, serving: 123, cal100: 52,  p100: 1.2,  c100: 11.9, f100: 0.7  },
    { name: 'Higos frescos',            brand: null, serving: 64,  cal100: 74,  p100: 0.8,  c100: 19.2, f100: 0.3  },
    { name: 'Kiwi',                     brand: null, serving: 76,  cal100: 61,  p100: 1.1,  c100: 14.7, f100: 0.5  },
    // Seeds & specialty
    { name: 'Semillas de chía',         brand: null, serving: 12,  cal100: 486, p100: 16.5, c100: 42.1, f100: 30.7 },
    { name: 'Semillas de hemp',         brand: null, serving: 30,  cal100: 553, p100: 31.6, c100: 8.7,  f100: 48.8 },
    { name: 'Edamame',                  brand: null, serving: 155, cal100: 122, p100: 11.9, c100: 8.9,  f100: 5.2, state: 'cocido'  },
    // Extra protein sources
    { name: 'Sardinas (enlatadas)',      brand: null, serving: 48,  cal100: 208, p100: 24.6, c100: 0.0,  f100: 11.5 },
    { name: 'Ricotta',                  brand: null, serving: 60,  cal100: 174, p100: 11.3, c100: 3.0,  f100: 13.0 },
    { name: 'Yogurt natural (sin grasa)',brand: null, serving: 240, cal100: 56,  p100: 5.7,  c100: 7.7,  f100: 0.4  },
    // ── Costco E. Bayamón — Proteins ─────────────────────────────────────────
    { name: 'Kirkland Chicken Breast (lata)',   brand:'Kirkland Signature', serving: 56,  cal100: 140, p100: 30.0, c100: 0.0,  f100: 2.0  },
    { name: 'Kirkland Albacore Tuna (agua)',    brand:'Kirkland Signature', serving: 56,  cal100: 107, p100: 23.2, c100: 0.0,  f100: 1.8  },
    { name: 'Wild Planet Albacore Wild Tuna',   brand:'Wild Planet',        serving: 56,  cal100: 143, p100: 25.0, c100: 0.0,  f100: 4.5  },
    { name: 'Chicken of the Sea Tuna (agua)',   brand:'Chicken of the Sea', serving: 56,  cal100: 98,  p100: 21.4, c100: 0.0,  f100: 0.9  },
    { name: "Morey's Salmon Silvestre Sazonado",brand:"Morey's",            serving: 112, cal100: 161, p100: 18.8, c100: 2.7,  f100: 8.0, state: 'cocido' },
    { name: 'Kirkland Steak Strips (jerky)',    brand:'Kirkland Signature', serving: 28,  cal100: 286, p100: 35.7, c100: 14.3, f100: 8.9  },
    { name: 'Kirkland Chicken Tenderloins',     brand:'Kirkland Signature', serving: 112, cal100: 120, p100: 26.0, c100: 0.0,  f100: 1.5  },
    // ── Costco E. Bayamón — Dairy / Yogurt ───────────────────────────────────
    { name: 'Kirkland Greek Yogurt Orgánico',   brand:'Kirkland Signature', serving: 170, cal100: 76,  p100: 10.6, c100: 4.7,  f100: 1.8  },
    { name: 'Oikos Triple Zero Greek Yogurt',   brand:'Oikos',              serving: 150, cal100: 60,  p100: 10.0, c100: 6.0,  f100: 0.0  },
    { name: 'Chobani Protein Greek Yogurt',     brand:'Chobani',            serving: 190, cal100: 63,  p100: 10.5, c100: 4.2,  f100: 1.3  },
    // ── Costco E. Bayamón — Protein Bars & Shakes ────────────────────────────
    { name: 'Kirkland Chewy Protein Bar',       brand:'Kirkland Signature', serving: 40,  cal100: 475, p100: 22.5, c100: 57.5, f100: 20.0 },
    { name: 'Kirkland Protein Bar',             brand:'Kirkland Signature', serving: 60,  cal100: 317, p100: 35.0, c100: 35.0, f100: 11.7 },
    { name: 'FITCRUNCH Protein Bar',            brand:'FITCRUNCH',          serving: 46,  cal100: 413, p100: 34.8, c100: 43.5, f100: 15.2 },
    { name: 'Nature Valley Protein Bar',        brand:'Nature Valley',      serving: 40,  cal100: 475, p100: 25.0, c100: 40.0, f100: 27.5 },
    { name: 'Pure Protein Bar',                 brand:'Pure Protein',       serving: 50,  cal100: 360, p100: 40.0, c100: 30.0, f100: 10.0 },
    { name: 'BUILT Puff Protein Bar',           brand:'BUILT',              serving: 40,  cal100: 275, p100: 42.5, c100: 25.0, f100: 3.8  },
    { name: 'Premier Protein Shake 30g',        brand:'Premier Protein',    serving: 325, cal100: 49,  p100: 9.2,  c100: 1.5,  f100: 0.9  },
    { name: 'Vital Proteins Collagen Peptides', brand:'Vital Proteins',     serving: 10,  cal100: 350, p100: 90.0, c100: 0.0,  f100: 0.0  },
    { name: 'Orgain Collagen Péptidos',         brand:'Orgain',             serving: 10,  cal100: 400, p100: 90.0, c100: 0.0,  f100: 0.0  },
    { name: 'Orgain Proteína Vegetal Powder',   brand:'Orgain',             serving: 46,  cal100: 326, p100: 45.7, c100: 32.6, f100: 8.7  },
    // ── Costco E. Bayamón — Nuts & Butters ───────────────────────────────────
    { name: 'Kirkland Peanut Butter Orgánico',  brand:'Kirkland Signature', serving: 32,  cal100: 594, p100: 21.9, c100: 25.0, f100: 50.0 },
    { name: 'Kirkland Almond Butter',           brand:'Kirkland Signature', serving: 32,  cal100: 625, p100: 21.9, c100: 18.8, f100: 56.3 },
    { name: 'Kirkland Mixed Nuts',              brand:'Kirkland Signature', serving: 28,  cal100: 607, p100: 17.9, c100: 21.4, f100: 50.0 },
    { name: 'Kirkland Super Large Peanuts',     brand:'Kirkland Signature', serving: 28,  cal100: 571, p100: 25.0, c100: 17.9, f100: 46.4 },
    // ── Costco E. Bayamón — Grains & Snacks ──────────────────────────────────
    { name: 'Seeds of Change Quinoa & Brown Rice',brand:'Seeds of Change',  serving: 160, cal100: 137, p100: 3.1,  c100: 27.5, f100: 1.9, state: 'cocido'  },
    { name: 'Kirkland Ancient Grain Granola',   brand:'Kirkland Signature', serving: 55,  cal100: 400, p100: 7.3,  c100: 63.6, f100: 16.4 },
    { name: 'Kirkland Soft Chewy Granola Bar',  brand:'Kirkland Signature', serving: 24,  cal100: 375, p100: 4.2,  c100: 75.0, f100: 8.3  },
    { name: 'Simple Mills Almond Flour Crackers',brand:'Simple Mills',      serving: 28,  cal100: 464, p100: 7.1,  c100: 53.6, f100: 25.0 },
    // ── Costco E. Bayamón — Produce & Frozen ─────────────────────────────────
    { name: 'Kirkland Stir-Fry Vegetable Blend',brand:'Kirkland Signature', serving: 85,  cal100: 35,  p100: 2.4,  c100: 7.1,  f100: 0.1  },
    { name: 'Kirkland Organic Broccoli (frozen)',brand:'Kirkland Signature', serving: 85,  cal100: 35,  p100: 2.4,  c100: 7.1,  f100: 0.1  },
    { name: 'Kirkland Three Berry Blend',       brand:'Kirkland Signature', serving: 130, cal100: 50,  p100: 0.8,  c100: 12.3, f100: 0.1  },
    { name: 'Kirkland Organic Diced Tomatoes',  brand:'Kirkland Signature', serving: 127, cal100: 20,  p100: 0.8,  c100: 3.9,  f100: 0.0  },
    { name: 'Kirkland Organic Strawberries (frozen)',brand:'Kirkland Signature',serving:100,cal100: 33, p100: 0.7,  c100: 7.7,  f100: 0.3  },
    { name: 'Kirkland Organic Blueberries (frozen)',brand:'Kirkland Signature',serving:100,cal100: 57,  p100: 0.7,  c100: 14.5, f100: 0.3  },
    { name: 'Del Monte Green Beans (lata)',     brand:'Del Monte',          serving: 120, cal100: 17,  p100: 0.8,  c100: 3.3,  f100: 0.0  },
    { name: 'Repollo de Bruselas (orgánico)',   brand: null,                serving: 88,  cal100: 43,  p100: 3.4,  c100: 9.1,  f100: 0.3, state: 'seco'  },
    { name: 'Repollo de Bruselas (hervido)',    brand: null,                serving: 88,  cal100: 36,  p100: 2.6,  c100: 7.1,  f100: 0.5 }, // fdc 169971
    // ── Costco E. Bayamón — Beverages ────────────────────────────────────────
    { name: 'Kirkland Organic Coconut Water',   brand:'Kirkland Signature', serving: 330, cal100: 18,  p100: 0.0,  c100: 4.5,  f100: 0.0  },
    { name: 'Vita Coco Coconut Water',          brand:'Vita Coco',          serving: 330, cal100: 18,  p100: 0.0,  c100: 4.5,  f100: 0.0  },
    { name: 'Alani Nu Energy Drink',            brand:'Alani Nu',           serving: 355, cal100: 3,   p100: 0.0,  c100: 0.6,  f100: 0.0  },
    { name: 'Kirkland Sparkling Energy Drink',  brand:'Kirkland Signature', serving: 355, cal100: 3,   p100: 0.0,  c100: 0.6,  f100: 0.0  },
    { name: 'PRIME Hydration Drink',            brand:'PRIME',              serving: 500, cal100: 5,   p100: 0.4,  c100: 1.0,  f100: 0.0  },
    // Condiments & Sauces (serving = 1 tbsp ~15g unless noted)
    { name: 'Mayonesa',              brand: null, serving: 15,  cal100: 680, p100: 0.9,  c100: 0.6,  f100: 75.0 },
    { name: 'Mayonesa light',        brand: null, serving: 15,  cal100: 320, p100: 0.9,  c100: 5.0,  f100: 32.0 },
    { name: 'Ketchup / Catsup',      brand: null, serving: 15,  cal100: 101, p100: 1.3,  c100: 25.0, f100: 0.1  },
    { name: 'Mostaza amarilla',      brand: null, serving: 5,   cal100: 66,  p100: 4.4,  c100: 5.8,  f100: 3.6  },
    { name: 'Mostaza Dijon',         brand: null, serving: 5,   cal100: 90,  p100: 5.0,  c100: 5.0,  f100: 5.0  },
    { name: 'Salsa de soya',         brand: null, serving: 15,  cal100: 53,  p100: 8.1,  c100: 4.9,  f100: 0.6  },
    { name: 'Salsa Worcestershire',  brand: null, serving: 5,   cal100: 78,  p100: 2.3,  c100: 19.0, f100: 0.1  },
    { name: 'Salsa picante / hot sauce',brand:null,serving:5,   cal100: 18,  p100: 1.0,  c100: 3.0,  f100: 0.5  },
    { name: 'Salsa BBQ',             brand: null, serving: 30,  cal100: 172, p100: 1.5,  c100: 40.0, f100: 0.5  },
    { name: 'Salsa de tomate (marinara)',brand:null,serving:60, cal100: 50,  p100: 1.7,  c100: 9.0,  f100: 1.0  },
    { name: 'Aderezo ranch',         brand: null, serving: 30,  cal100: 327, p100: 1.1,  c100: 6.3,  f100: 33.0 },
    { name: 'Aderezo cesar',         brand: null, serving: 30,  cal100: 340, p100: 3.0,  c100: 3.0,  f100: 35.0 },
    { name: 'Aderezo italiano',      brand: null, serving: 30,  cal100: 180, p100: 0.3,  c100: 4.0,  f100: 18.0 },
    { name: 'Aderezo balsámico',     brand: null, serving: 15,  cal100: 133, p100: 0.5,  c100: 27.0, f100: 0.4  },
    { name: 'Vinagre de manzana',    brand: null, serving: 15,  cal100: 21,  p100: 0.0,  c100: 0.9,  f100: 0.0  },
    { name: 'Crema agria',           brand: null, serving: 30,  cal100: 193, p100: 2.1,  c100: 4.4,  f100: 19.0 },
    { name: 'Guacamole',             brand: null, serving: 30,  cal100: 157, p100: 1.9,  c100: 8.6,  f100: 14.0 },
    { name: 'Hummus',                brand: null, serving: 30,  cal100: 166, p100: 8.0,  c100: 14.0, f100: 10.0 },
    { name: 'Mermelada / Jelly',     brand: null, serving: 20,  cal100: 250, p100: 0.4,  c100: 65.0, f100: 0.1  },
    { name: 'Miel',                  brand: null, serving: 21,  cal100: 304, p100: 0.3,  c100: 82.0, f100: 0.0  },
    { name: 'Syrup / Jarabe de maple',brand:null,  serving: 30,  cal100: 261, p100: 0.0,  c100: 67.0, f100: 0.1  },
    { name: 'Crema de cacahuate (PB)',brand:null,  serving: 32,  cal100: 588, p100: 25.0, c100: 20.0, f100: 50.0 },
    { name: 'Nutella / Hazelnut spread',brand:null,serving: 15, cal100: 539, p100: 6.3,  c100: 57.5, f100: 30.9 },

    // ── Common gaps (proteins) ───────────────────────────────────────────
    // Same rule as the proteins at the top of the list: both ways of weighing,
    // each its own row. The cooked numbers are the curated ones these rows
    // always had; the raw ones are USDA, lean-only cuts.
    { name: 'Chuleta de cerdo (cocida)',   brand: null, serving: 120, cal100: 231, p100: 26.0, c100: 0.0,  f100: 14.0 },
    { name: 'Chuleta de cerdo (cruda)',    brand: null, serving: 120, cal100: 123, p100: 23.8, c100: 0.0,  f100: 3.1  }, // fdc 168263
    { name: 'Lomo de cerdo (cocido)',      brand: null, serving: 120, cal100: 170, p100: 26.0, c100: 0.0,  f100: 7.0  },
    { name: 'Lomo de cerdo (crudo)',       brand: null, serving: 120, cal100: 109, p100: 21.0, c100: 0.0,  f100: 2.2  }, // fdc 168249
    { name: 'Bistec de res / Carne de res (cocido)', brand: null, serving: 120, cal100: 206, p100: 28.0, c100: 0.0, f100: 9.0 },
    { name: 'Bistec de res / Carne de res (crudo)',  brand: null, serving: 120, cal100: 131, p100: 22.1, c100: 0.0, f100: 4.1 }, // fdc 174055
    { name: 'Pechuga de pavo (cocida)',    brand: null, serving: 120, cal100: 135, p100: 30.0, c100: 0.0,  f100: 1.0  },
    { name: 'Pechuga de pavo (cruda)',     brand: null, serving: 120, cal100: 114, p100: 23.3, c100: 0.0,  f100: 2.3  }, // fdc 174515
    { name: 'Bacalao / Cod (cocido)',      brand: null, serving: 120, cal100: 105, p100: 23.0, c100: 0.0,  f100: 0.9  },
    { name: 'Bacalao / Cod (crudo)',       brand: null, serving: 120, cal100: 82,  p100: 17.8, c100: 0.0,  f100: 0.7  }, // fdc 171955
    { name: 'Salchicha / Hot dog',     brand: null, serving: 45,  cal100: 290, p100: 10.0, c100: 4.0,  f100: 26.0 },
    { name: 'Chorizo',                 brand: null, serving: 60,  cal100: 455, p100: 24.0, c100: 2.0,  f100: 38.0 },
    { name: 'Garbanzos (cocidos)',     brand: null, serving: 100, cal100: 164, p100: 8.9,  c100: 27.4, f100: 2.6  },

    // ── Common gaps (dairy / cheese) ─────────────────────────────────────
    { name: 'Queso blanco / Queso del país', brand: null, serving: 40, cal100: 300, p100: 21.0, c100: 3.0, f100: 23.0 },
    { name: 'Queso parmesano',         brand: null, serving: 15,  cal100: 431, p100: 38.0, c100: 4.0,  f100: 29.0 },
    { name: 'Crema / Heavy cream',     brand: null, serving: 30,  cal100: 340, p100: 2.8,  c100: 2.8,  f100: 36.0 },
    { name: 'Helado de vainilla',      brand: null, serving: 65,  cal100: 207, p100: 3.5,  c100: 24.0, f100: 11.0 },

    // ── Common gaps (nuts / fats) ────────────────────────────────────────
    { name: 'Anacardos / Cashews',     brand: null, serving: 28,  cal100: 553, p100: 18.0, c100: 30.0, f100: 44.0 },
    { name: 'Pistachos',               brand: null, serving: 28,  cal100: 562, p100: 20.0, c100: 28.0, f100: 45.0 },
    { name: 'Aceitunas / Olives',      brand: null, serving: 15,  cal100: 115, p100: 0.8,  c100: 6.0,  f100: 11.0 },

    // ── Common gaps (carbs) ──────────────────────────────────────────────
    { name: 'Cereal (hojuelas de maíz)', brand: null, serving: 30, cal100: 357, p100: 7.0, c100: 84.0, f100: 0.9 },

    // ── Common gaps (fruits) ─────────────────────────────────────────────
    { name: 'Sandía / Watermelon',     brand: null, serving: 150, cal100: 30,  p100: 0.6,  c100: 7.6,  f100: 0.2  },
    { name: 'Melón / Cantaloupe',      brand: null, serving: 150, cal100: 34,  p100: 0.8,  c100: 8.0,  f100: 0.2  },
    { name: 'Uvas / Grapes',           brand: null, serving: 100, cal100: 69,  p100: 0.7,  c100: 18.0, f100: 0.2  },
    { name: 'Papaya / Lechosa',        brand: null, serving: 140, cal100: 43,  p100: 0.5,  c100: 11.0, f100: 0.3, state: 'na'  },
    { name: 'Pera / Pear',             brand: null, serving: 150, cal100: 57,  p100: 0.4,  c100: 15.0, f100: 0.1  },
    { name: 'Toronja / Grapefruit',    brand: null, serving: 150, cal100: 42,  p100: 0.8,  c100: 11.0, f100: 0.1  },

    // ── Common gaps (vegetables) ─────────────────────────────────────────
    { name: 'Calabacín / Zucchini',    brand: null, serving: 100, cal100: 17,  p100: 1.2,  c100: 3.1,  f100: 0.3  },
    { name: 'Habichuelas tiernas / Green beans', brand: null, serving: 100, cal100: 35, p100: 1.9, c100: 7.9, f100: 0.2, state: 'na' },

    // ══ Comida criolla puertorriqueña — platos compuestos (macros aprox. por 100g) ══
    // ── Plátano y viandas ────────────────────────────────────────────────
    { name: 'Tostones',                brand: null, serving: 80,  cal100: 250, p100: 2.0,  c100: 38.0, f100: 11.0 },
    { name: 'Tostones rellenos',       brand: null, serving: 100, cal100: 270, p100: 8.0,  c100: 30.0, f100: 13.0 },
    { name: 'Amarillos / Plátanos maduros fritos', brand: null, serving: 100, cal100: 230, p100: 1.3, c100: 38.0, f100: 8.0 },
    { name: 'Mofongo',                 brand: null, serving: 150, cal100: 290, p100: 5.0,  c100: 35.0, f100: 15.0 },
    { name: 'Mofongo relleno',         brand: null, serving: 200, cal100: 250, p100: 12.0, c100: 25.0, f100: 12.0 },
    { name: 'Canoas (plátano relleno)',brand: null, serving: 150, cal100: 210, p100: 7.0,  c100: 24.0, f100: 10.0, state: 'cocido' },
    { name: 'Pastelón',                brand: null, serving: 150, cal100: 200, p100: 9.0,  c100: 18.0, f100: 11.0 },
    { name: 'Piononos',                brand: null, serving: 120, cal100: 230, p100: 8.0,  c100: 22.0, f100: 12.0 },
    { name: 'Alcapurrias',             brand: null, serving: 100, cal100: 280, p100: 6.0,  c100: 24.0, f100: 18.0 },
    { name: 'Arañitas',                brand: null, serving: 80,  cal100: 300, p100: 2.0,  c100: 36.0, f100: 17.0 },
    { name: 'Mariquitas / Plátano chips', brand: null, serving: 30, cal100: 520, p100: 2.0, c100: 64.0, f100: 29.0, state: 'cocido' },
    { name: 'Jibarito',                brand: null, serving: 250, cal100: 250, p100: 13.0, c100: 22.0, f100: 13.0 },
    // ── Frituras ─────────────────────────────────────────────────────────
    { name: 'Bacalaítos',              brand: null, serving: 60,  cal100: 290, p100: 8.0,  c100: 30.0, f100: 15.0 },
    { name: 'Sorullitos de maíz',      brand: null, serving: 60,  cal100: 310, p100: 6.0,  c100: 38.0, f100: 15.0 },
    { name: 'Empanadillas / Pastelillos', brand: null, serving: 90, cal100: 300, p100: 9.0, c100: 28.0, f100: 17.0 },
    { name: 'Rellenos de papa',        brand: null, serving: 120, cal100: 250, p100: 7.0,  c100: 24.0, f100: 14.0, state: 'cocido' },
    { name: 'Almojábanas',             brand: null, serving: 60,  cal100: 330, p100: 7.0,  c100: 35.0, f100: 18.0 },
    // ── Arroz, habichuelas y viandas ─────────────────────────────────────
    { name: 'Arroz con gandules',      brand: null, serving: 150, cal100: 160, p100: 3.5,  c100: 28.0, f100: 4.0, state: 'cocido'  },
    { name: 'Arroz con pollo',         brand: null, serving: 200, cal100: 165, p100: 9.0,  c100: 20.0, f100: 5.0, state: 'cocido'  },
    { name: 'Arroz mamposteao',        brand: null, serving: 150, cal100: 180, p100: 5.0,  c100: 28.0, f100: 5.0, state: 'cocido'  },
    { name: 'Habichuelas guisadas',    brand: null, serving: 130, cal100: 110, p100: 5.0,  c100: 18.0, f100: 2.0  },
    { name: 'Pasteles',                brand: null, serving: 150, cal100: 180, p100: 6.0,  c100: 22.0, f100: 8.0  },
    { name: 'Funche / Polenta',        brand: null, serving: 150, cal100: 90,  p100: 2.0,  c100: 16.0, f100: 2.0  },
    // ── Carnes criollas ──────────────────────────────────────────────────
    { name: 'Pernil (cerdo asado)',    brand: null, serving: 120, cal100: 290, p100: 25.0, c100: 0.0,  f100: 21.0 },
    { name: 'Pollo guisado',           brand: null, serving: 150, cal100: 150, p100: 16.0, c100: 4.0,  f100: 8.0  },
    { name: 'Carne guisada',           brand: null, serving: 150, cal100: 185, p100: 18.0, c100: 6.0,  f100: 9.0  },
    { name: 'Pollo frito',             brand: null, serving: 120, cal100: 250, p100: 20.0, c100: 9.0,  f100: 15.0 },
    { name: 'Chuleta can-can',         brand: null, serving: 150, cal100: 350, p100: 22.0, c100: 8.0,  f100: 25.0, state: 'cocido' },
    { name: 'Bistec encebollado',      brand: null, serving: 150, cal100: 200, p100: 22.0, c100: 5.0,  f100: 10.0, state: 'cocido' },
    { name: 'Costillas BBQ',           brand: null, serving: 150, cal100: 290, p100: 22.0, c100: 8.0,  f100: 19.0, state: 'cocido' },
    // ── Pan y desayuno ───────────────────────────────────────────────────
    { name: 'Mallorca',                brand: null, serving: 80,  cal100: 350, p100: 7.0,  c100: 50.0, f100: 13.0 },
    { name: 'Pan sobao',               brand: null, serving: 60,  cal100: 280, p100: 8.0,  c100: 50.0, f100: 5.0  },
    { name: 'Quesito',                 brand: null, serving: 60,  cal100: 380, p100: 6.0,  c100: 40.0, f100: 22.0 },
    { name: 'Tripleta',                brand: null, serving: 250, cal100: 250, p100: 14.0, c100: 22.0, f100: 12.0 },
    // ── Sopas y guisos ───────────────────────────────────────────────────
    { name: 'Sancocho',                brand: null, serving: 250, cal100: 100, p100: 7.0,  c100: 10.0, f100: 3.0  },
    { name: 'Mondongo',                brand: null, serving: 250, cal100: 120, p100: 9.0,  c100: 8.0,  f100: 6.0  },
    { name: 'Asopao de pollo',         brand: null, serving: 250, cal100: 90,  p100: 7.0,  c100: 10.0, f100: 2.0, state: 'cocido'  },
    // ── Postres ──────────────────────────────────────────────────────────
    { name: 'Flan',                    brand: null, serving: 100, cal100: 150, p100: 4.0,  c100: 22.0, f100: 5.0  },
    { name: 'Tembleque',               brand: null, serving: 100, cal100: 150, p100: 1.5,  c100: 22.0, f100: 6.0  },
    { name: 'Arroz con dulce',         brand: null, serving: 120, cal100: 200, p100: 2.5,  c100: 35.0, f100: 6.0, state: 'cocido'  },
    { name: 'Tres leches',             brand: null, serving: 100, cal100: 290, p100: 6.0,  c100: 38.0, f100: 13.0 },
    { name: 'Besito de coco / Dulce de coco', brand: null, serving: 40, cal100: 400, p100: 3.0, c100: 55.0, f100: 19.0 },
    // ── Fast food / restaurante (EE.UU.) ─────────────────────────────────
    { name: 'Hamburguesa sencilla (con pan)',   brand: null, serving: 100, cal100: 245, p100: 12.2, c100: 30.0, f100: 9.0, state: 'cocido'  },
    { name: 'Cheeseburger / Hamburguesa con queso', brand: null, serving: 113, cal100: 265, p100: 13.3, c100: 28.0, f100: 11.5, state: 'cocido' },
    { name: 'Hamburguesa doble con queso',      brand: null, serving: 219, cal100: 247, p100: 11.5, c100: 20.5, f100: 12.8, state: 'cocido' },
    { name: 'Papas fritas',                     brand: null, serving: 117, cal100: 312, p100: 3.4,  c100: 41.0, f100: 15.0 },
    { name: 'Nuggets de pollo',                 brand: null, serving: 96,  cal100: 297, p100: 15.5, c100: 18.0, f100: 18.8, state: 'cocido' },
    { name: 'Pizza de queso (slice)',           brand: null, serving: 107, cal100: 266, p100: 11.0, c100: 33.0, f100: 10.0 },
    { name: 'Pizza de pepperoni (slice)',       brand: null, serving: 113, cal100: 298, p100: 13.0, c100: 34.0, f100: 12.0 },
    { name: 'Hot dog completo (con pan)',       brand: null, serving: 100, cal100: 290, p100: 10.4, c100: 24.0, f100: 17.0 },
    { name: 'Taco de carne (crujiente)',        brand: null, serving: 78,  cal100: 218, p100: 10.3, c100: 16.7, f100: 12.8, state: 'cocido' },
    { name: 'Burrito de pollo',                 brand: null, serving: 250, cal100: 180, p100: 10.0, c100: 22.0, f100: 5.5, state: 'cocido'  },
    { name: 'Quesadilla de pollo',              brand: null, serving: 180, cal100: 260, p100: 14.0, c100: 22.0, f100: 13.0, state: 'cocido' },
    { name: 'Alitas Buffalo',                   brand: null, serving: 100, cal100: 220, p100: 18.3, c100: 2.9,  f100: 14.7 },
    { name: 'Chicken tenders / Dedos de pollo', brand: null, serving: 130, cal100: 271, p100: 18.7, c100: 17.6, f100: 14.0, state: 'cocido' },
    { name: 'Sandwich de pollo (fast food)',    brand: null, serving: 190, cal100: 250, p100: 13.5, c100: 25.0, f100: 11.0, state: 'cocido' },
    { name: 'Wrap de pollo',                    brand: null, serving: 220, cal100: 190, p100: 12.5, c100: 18.5, f100: 7.5, state: 'cocido'  },
    { name: 'Sub de pavo (6 pulgadas)',         brand: null, serving: 219, cal100: 114, p100: 8.2,  c100: 18.7, f100: 1.6, state: 'cocido'  },
    { name: 'Ensalada César con pollo',         brand: null, serving: 300, cal100: 127, p100: 10.0, c100: 5.0,  f100: 7.5, state: 'cocido'  },
    { name: 'Aros de cebolla',                  brand: null, serving: 85,  cal100: 411, p100: 4.6,  c100: 46.0, f100: 23.0 },
    // ── Comfort americano / casero ───────────────────────────────────────
    { name: 'Mac and cheese',                   brand: null, serving: 200, cal100: 176, p100: 6.6,  c100: 20.1, f100: 7.8  },
    { name: 'Lasaña de carne',                  brand: null, serving: 250, cal100: 132, p100: 8.0,  c100: 12.4, f100: 5.4, state: 'cocido'  },
    { name: 'Espagueti con carne',              brand: null, serving: 250, cal100: 129, p100: 6.7,  c100: 15.9, f100: 4.3, state: 'cocido'  },
    { name: 'Puré de papa',                     brand: null, serving: 210, cal100: 113, p100: 1.9,  c100: 17.0, f100: 4.2, state: 'cocido'  },
    { name: 'Sopa de pollo con fideos',         brand: null, serving: 245, cal100: 36,  p100: 2.5,  c100: 3.7,  f100: 1.2, state: 'cocido'  },
    { name: 'Sopa de vegetales',                brand: null, serving: 245, cal100: 30,  p100: 1.3,  c100: 5.5,  f100: 0.5  },
    { name: 'Chili con carne',                  brand: null, serving: 250, cal100: 115, p100: 8.0,  c100: 9.0,  f100: 5.4, state: 'cocido'  },
    { name: 'Meatloaf / Pastel de carne',       brand: null, serving: 150, cal100: 200, p100: 15.0, c100: 8.0,  f100: 12.0, state: 'cocido' },
    { name: 'Pollo rostizado (rotisserie)',     brand: null, serving: 140, cal100: 190, p100: 24.0, c100: 0.0,  f100: 10.0, state: 'cocido' },
    { name: 'Grilled cheese / Sandwich de queso', brand: null, serving: 120, cal100: 330, p100: 12.0, c100: 30.0, f100: 18.0 },
    { name: 'Sandwich BLT',                     brand: null, serving: 150, cal100: 240, p100: 10.0, c100: 22.0, f100: 12.5 },
    { name: 'Sandwich PB&J',                    brand: null, serving: 100, cal100: 350, p100: 11.0, c100: 42.0, f100: 16.0 },
    { name: 'Ensalada de atún (con mayonesa)',  brand: null, serving: 100, cal100: 187, p100: 16.0, c100: 3.5,  f100: 12.0, state: 'cocido' },
    // ── Desayuno americano ───────────────────────────────────────────────
    { name: 'Pancakes / Panqueques',            brand: null, serving: 114, cal100: 227, p100: 6.4,  c100: 28.0, f100: 9.7  },
    { name: 'Waffles',                          brand: null, serving: 75,  cal100: 291, p100: 7.9,  c100: 33.0, f100: 14.0 },
    { name: 'Tostada francesa / French toast',  brand: null, serving: 130, cal100: 229, p100: 7.7,  c100: 25.0, f100: 11.0 },
    { name: 'Bagel',                            brand: null, serving: 105, cal100: 250, p100: 10.0, c100: 49.0, f100: 1.5  },
    { name: 'Croissant',                        brand: null, serving: 67,  cal100: 406, p100: 8.2,  c100: 45.8, f100: 21.0 },
    { name: 'Donut glaseado',                   brand: null, serving: 60,  cal100: 421, p100: 5.1,  c100: 49.0, f100: 22.8 },
    { name: 'Muffin de arándanos',              brand: null, serving: 113, cal100: 377, p100: 4.5,  c100: 54.0, f100: 16.0 },
    { name: 'Avena cocida (con agua)',          brand: null, serving: 234, cal100: 71,  p100: 2.5,  c100: 12.0, f100: 1.5  },
    { name: 'Cereal Cheerios',                  brand: null, serving: 28,  cal100: 376, p100: 12.1, c100: 73.2, f100: 6.7  },
    { name: 'Granola',                          brand: null, serving: 61,  cal100: 471, p100: 10.0, c100: 64.0, f100: 20.0 },
    { name: 'Huevo frito',                      brand: null, serving: 46,  cal100: 196, p100: 13.6, c100: 0.8,  f100: 15.0 },
    { name: 'Hash browns / Papas doradas',      brand: null, serving: 105, cal100: 265, p100: 3.0,  c100: 28.5, f100: 15.9, state: 'cocido' },
    { name: 'Salchicha de desayuno',            brand: null, serving: 48,  cal100: 325, p100: 13.0, c100: 2.0,  f100: 30.0 },
    // ── Snacks y dulces ──────────────────────────────────────────────────
    { name: 'Papitas / Potato chips',           brand: null, serving: 28,  cal100: 536, p100: 7.0,  c100: 53.0, f100: 34.0 },
    { name: 'Tortilla chips / Nachos (solos)',  brand: null, serving: 28,  cal100: 497, p100: 7.8,  c100: 63.0, f100: 24.0 },
    { name: 'Nachos con queso',                 brand: null, serving: 113, cal100: 306, p100: 8.0,  c100: 32.0, f100: 16.5 },
    { name: 'Pretzels',                         brand: null, serving: 28,  cal100: 380, p100: 10.0, c100: 80.0, f100: 2.9  },
    { name: 'Palomitas de maíz (con mantequilla)', brand: null, serving: 33, cal100: 500, p100: 9.0, c100: 57.0, f100: 28.0 },
    { name: 'Galletas saladas (soda crackers)', brand: null, serving: 28,  cal100: 421, p100: 9.4,  c100: 71.0, f100: 10.5 },
    { name: 'Galletas María',                   brand: null, serving: 26,  cal100: 443, p100: 7.0,  c100: 75.0, f100: 12.0 },
    { name: 'Galleta de chocolate chip',        brand: null, serving: 30,  cal100: 488, p100: 5.1,  c100: 65.0, f100: 23.0 },
    { name: 'Brownie',                          brand: null, serving: 56,  cal100: 466, p100: 6.0,  c100: 58.0, f100: 24.0 },
    { name: 'Cheesecake',                       brand: null, serving: 125, cal100: 321, p100: 5.5,  c100: 25.5, f100: 22.5 },
    { name: 'Pastel de manzana / Apple pie',    brand: null, serving: 125, cal100: 237, p100: 1.9,  c100: 34.0, f100: 11.0 },
    { name: 'Helado de chocolate',              brand: null, serving: 66,  cal100: 216, p100: 3.8,  c100: 28.2, f100: 11.0 },
    { name: 'Chocolate con leche (barra)',      brand: null, serving: 43,  cal100: 535, p100: 7.7,  c100: 59.0, f100: 30.0 },
    // ── Puerto Rico: platos y antojos adicionales ────────────────────────
    { name: 'Arroz blanco con habichuelas',     brand: null, serving: 300, cal100: 128, p100: 4.5,  c100: 24.0, f100: 1.5, state: 'cocido'  },
    { name: 'Serenata de bacalao',              brand: null, serving: 250, cal100: 120, p100: 8.0,  c100: 10.0, f100: 5.0, state: 'cocido'  },
    { name: 'Bacalao guisado',                  brand: null, serving: 250, cal100: 105, p100: 12.0, c100: 6.0,  f100: 3.5  },
    { name: 'Ensalada de coditos',              brand: null, serving: 200, cal100: 202, p100: 3.5,  c100: 22.0, f100: 11.0, state: 'cocido' },
    { name: 'Ensalada de papa',                 brand: null, serving: 200, cal100: 143, p100: 2.7,  c100: 11.0, f100: 10.0, state: 'cocido' },
    { name: 'Guineítos en escabeche',           brand: null, serving: 150, cal100: 135, p100: 1.0,  c100: 18.0, f100: 7.0  },
    { name: 'Pinchos de pollo',                 brand: null, serving: 120, cal100: 175, p100: 25.0, c100: 3.0,  f100: 7.0, state: 'cocido'  },
    { name: 'Pinchos de cerdo',                 brand: null, serving: 120, cal100: 220, p100: 22.0, c100: 3.0,  f100: 13.0, state: 'cocido' },
    { name: 'Chicharrón de pollo',              brand: null, serving: 150, cal100: 290, p100: 22.0, c100: 12.0, f100: 17.0, state: 'cocido' },
    { name: 'Chicharrón de cerdo',              brand: null, serving: 28,  cal100: 544, p100: 61.0, c100: 0.0,  f100: 31.0, state: 'cocido' },
    { name: 'Carne frita de cerdo',             brand: null, serving: 150, cal100: 290, p100: 25.0, c100: 3.0,  f100: 19.0 },
    { name: 'Bistec empanizado',                brand: null, serving: 180, cal100: 250, p100: 18.0, c100: 12.0, f100: 15.0, state: 'cocido' },
    { name: 'Churrasco (con chimichurri)',      brand: null, serving: 170, cal100: 250, p100: 26.0, c100: 1.0,  f100: 16.0 },
    { name: 'Camarones al ajillo',              brand: null, serving: 150, cal100: 150, p100: 18.0, c100: 3.0,  f100: 7.0, state: 'cocido'  },
    { name: 'Arroz con calamares',              brand: null, serving: 250, cal100: 145, p100: 6.0,  c100: 25.0, f100: 2.5, state: 'cocido'  },
    { name: 'Arroz chino boricua (frito)',      brand: null, serving: 300, cal100: 163, p100: 6.0,  c100: 21.0, f100: 5.5  },
    { name: 'Salchichas guisadas (de lata)',    brand: null, serving: 150, cal100: 200, p100: 9.0,  c100: 6.0,  f100: 16.0 },
    { name: 'Corned beef guisado',              brand: null, serving: 150, cal100: 180, p100: 12.0, c100: 6.0,  f100: 12.0 },
    { name: 'Jamonilla / Spam (frita)',         brand: null, serving: 56,  cal100: 310, p100: 13.0, c100: 3.0,  f100: 27.0 },
    { name: 'Morcilla',                         brand: null, serving: 100, cal100: 379, p100: 14.6, c100: 1.3,  f100: 34.5 },
    { name: 'Longaniza',                        brand: null, serving: 75,  cal100: 320, p100: 15.0, c100: 2.0,  f100: 28.0 },
    { name: 'Salchichón',                       brand: null, serving: 28,  cal100: 336, p100: 19.0, c100: 2.0,  f100: 28.0 },
    { name: 'Revoltillo con jamón',             brand: null, serving: 120, cal100: 170, p100: 12.0, c100: 2.0,  f100: 12.5 },
    { name: 'Pan de agua',                      brand: null, serving: 60,  cal100: 270, p100: 8.5,  c100: 55.0, f100: 1.5  },
    { name: 'Tostada con mantequilla (pan sobao)', brand: null, serving: 60, cal100: 330, p100: 7.0, c100: 45.0, f100: 13.0 },
    { name: 'Sandwich de jamón y queso',        brand: null, serving: 150, cal100: 250, p100: 12.5, c100: 25.0, f100: 11.0 },
    { name: 'Sandwich cubano',                  brand: null, serving: 250, cal100: 240, p100: 15.0, c100: 22.0, f100: 10.5 },
    { name: 'Arepas de coco',                   brand: null, serving: 60,  cal100: 380, p100: 6.0,  c100: 50.0, f100: 17.0 },
    { name: 'Avena caliente (con leche y azúcar)', brand: null, serving: 240, cal100: 95, p100: 3.5, c100: 15.0, f100: 2.3, state: 'cocido' },
    { name: 'Farina (crema de trigo)',          brand: null, serving: 240, cal100: 65,  p100: 1.8,  c100: 13.5, f100: 0.3  },
    { name: 'Batida de frutas (con leche)',     brand: null, serving: 350, cal100: 85,  p100: 2.5,  c100: 16.0, f100: 1.5  },
    { name: 'Limber de coco',                   brand: null, serving: 100, cal100: 120, p100: 1.0,  c100: 20.0, f100: 4.0  },
    { name: 'Piragua',                          brand: null, serving: 200, cal100: 78,  p100: 0.0,  c100: 20.0, f100: 0.0  },
    { name: 'Coquito',                          brand: null, serving: 120, cal100: 220, p100: 2.5,  c100: 22.0, f100: 11.0 },
    { name: 'Malta India',                      brand: null, serving: 355, cal100: 54,  p100: 0.5,  c100: 13.0, f100: 0.0  },
    // ── Quesos, embutidos y proteínas adicionales ────────────────────────
    { name: 'Queso americano (slice)',          brand: null, serving: 21,  cal100: 297, p100: 16.4, c100: 8.7,  f100: 22.0 },
    { name: 'Queso suizo',                      brand: null, serving: 28,  cal100: 380, p100: 27.0, c100: 5.0,  f100: 28.0 },
    { name: 'Queso crema / Cream cheese',       brand: null, serving: 30,  cal100: 342, p100: 6.0,  c100: 5.5,  f100: 34.0 },
    { name: 'Tocineta de pavo / Turkey bacon',  brand: null, serving: 16,  cal100: 382, p100: 29.5, c100: 4.2,  f100: 28.0, state: 'cocido' },
    { name: 'Pepperoni',                        brand: null, serving: 28,  cal100: 504, p100: 19.3, c100: 1.2,  f100: 46.0 },
    { name: 'Salami',                           brand: null, serving: 28,  cal100: 336, p100: 21.8, c100: 2.4,  f100: 26.0 },
    { name: 'Atún en aceite',                   brand: null, serving: 85,  cal100: 198, p100: 29.0, c100: 0.0,  f100: 8.2, state: 'na'  },
    { name: 'Surimi / Cangrejo imitación',      brand: null, serving: 85,  cal100: 95,  p100: 7.6,  c100: 15.0, f100: 0.4  },
    // ── Bebidas adicionales ──────────────────────────────────────────────
    { name: 'Leche 2%',                         brand: null, serving: 240, cal100: 50,  p100: 3.3,  c100: 4.8,  f100: 2.0  },
    { name: 'Chocolate caliente',               brand: null, serving: 250, cal100: 77,  p100: 3.5,  c100: 10.5, f100: 2.3  },
];

// Normalize: remove accents so "huevo" matches "Huevo", "proteína" matches "proteina", etc.
function normalizeStr(s) {
    return s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

// English/alternate aliases for bilingual search support
const FOOD_ALIASES = {
    'Huevo entero':                  ['egg','eggs','whole egg','boiled egg','hard boiled egg'],
    'Huevo (clara)':                 ['egg white','egg whites','white egg'],
    'Huevo (yema)':                  ['egg yolk','egg yolks','yolk'],
    // Animal proteins exist twice, cooked and raw. Both halves answer the
    // bare word — "pollo" and "chicken" bring up the pair — and each half
    // also answers its own state, so a client who weighs raw can type
    // "pollo crudo" or "raw chicken" and land straight on their row.
    'Pechuga de pollo (cocida)':     ['chicken breast','chicken','grilled chicken','pollo','cooked chicken breast','pechuga cocida'],
    'Pechuga de pollo (cruda)':      ['chicken breast','chicken','pollo','raw chicken breast','raw chicken','pechuga cruda','pollo crudo'],
    'Muslo de pollo (cocido)':       ['chicken thigh','chicken leg','thigh','pollo','cooked chicken thigh','muslo cocido'],
    'Muslo de pollo (crudo)':        ['chicken thigh','chicken leg','thigh','pollo','raw chicken thigh','muslo crudo'],
    'Pollo molido (crudo)':          ['ground chicken','chicken ground','raw ground chicken','pollo molido'],
    'Pollo molido (cocido)':         ['ground chicken','chicken ground','cooked ground chicken','pollo molido'],
    'Carne molida 80/20 (cruda)':    ['ground beef','hamburger','burger meat','beef','raw ground beef','carne molida'],
    'Carne molida 80/20 (cocida)':   ['ground beef','hamburger','burger meat','beef','cooked ground beef','carne molida'],
    'Carne molida 90/10 (cruda)':    ['lean ground beef','lean beef','90 10 beef','raw lean ground beef','carne molida'],
    'Carne molida 90/10 (cocida)':   ['lean ground beef','lean beef','90 10 beef','cooked lean ground beef','carne molida'],
    'Salmon (crudo)':                ['salmon','fish','atlantic salmon','raw salmon'],
    'Salmon (cocido)':               ['salmon','fish','atlantic salmon','cooked salmon','baked salmon'],
    'Atun en agua':                  ['tuna','canned tuna','tuna fish','tuna in water'],
    'Camarones (cocidos)':           ['shrimp','prawns','seafood','cooked shrimp','camarones'],
    'Camarones (crudos)':            ['shrimp','prawns','seafood','raw shrimp','camarones'],
    'Jamon de pavo':                 ['turkey ham','deli turkey','turkey'],
    'Jamon de cerdo':                ['ham','pork ham','deli ham'],
    'Tocino / Bacon (cocido)':       ['bacon','crispy bacon','cooked bacon','tocino'],
    'Tocino / Bacon (crudo)':        ['bacon','raw bacon','uncooked bacon','tocino'],
    'Tilapia (cocida)':              ['tilapia','white fish','cooked tilapia'],
    'Tilapia (cruda)':               ['tilapia','white fish','raw tilapia'],
    'Pavo molido (crudo)':           ['ground turkey','turkey ground','raw ground turkey','pavo molido'],
    'Pavo molido (cocido)':          ['ground turkey','turkey ground','cooked ground turkey','pavo molido'],
    'Chuleta de cerdo (cocida)':     ['pork chop','cooked pork chop','chuleta'],
    'Chuleta de cerdo (cruda)':      ['pork chop','raw pork chop','chuleta cruda'],
    'Lomo de cerdo (cocido)':        ['pork tenderloin','pork loin','lomo'],
    'Lomo de cerdo (crudo)':         ['pork tenderloin','pork loin','raw pork tenderloin','lomo crudo'],
    'Bistec de res / Carne de res (cocido)': ['steak','beef steak','sirloin','cooked steak','bistec'],
    'Bistec de res / Carne de res (crudo)':  ['steak','beef steak','sirloin','raw steak','bistec crudo'],
    'Pechuga de pavo (cocida)':      ['turkey breast','cooked turkey breast','pechuga de pavo'],
    'Pechuga de pavo (cruda)':       ['turkey breast','raw turkey breast','pavo crudo'],
    'Bacalao / Cod (cocido)':        ['cod','codfish','cooked cod','bacalao'],
    'Bacalao / Cod (crudo)':         ['cod','codfish','raw cod','bacalao crudo'],
    'Leche entera':                  ['whole milk','milk','dairy'],
    'Leche descremada':              ['skim milk','fat free milk','low fat milk','nonfat milk'],
    'Yogurt griego (0%)':            ['greek yogurt','nonfat greek yogurt','yogurt','0 percent greek'],
    'Yogurt griego (2%)':            ['greek yogurt 2','2 percent greek yogurt','yogurt'],
    'Queso cheddar':                 ['cheddar cheese','cheddar','cheese'],
    'Queso cottage':                 ['cottage cheese','cottage'],
    'Queso mozzarella':              ['mozzarella','mozzarella cheese','mozz'],
    'Mantequilla':                   ['butter','unsalted butter'],
    'Arroz blanco (cocido)':         ['white rice','rice','cooked rice'],
    'Arroz integral (cocido)':       ['brown rice','whole grain rice'],
    'Avena (cruda)':                 ['oats','oatmeal','rolled oats','raw oats'],
    'Pan blanco':                    ['white bread','bread','loaf'],
    'Pan integral':                  ['whole wheat bread','whole grain bread','brown bread'],
    'Pasta (cocida)':                ['pasta','cooked pasta','noodles','spaghetti','penne'],
    'Papa / Patata':                 ['potato','potatoes','russet potato','baked potato'],
    'Papa / Patata (hervida)':       ['potato','potatoes','boiled potato','papa hervida','papa cocida'],
    'Camote / Batata':               ['sweet potato','yam','sweet potatoes'],
    'Camote / Batata (hervido)':     ['sweet potato','yam','boiled sweet potato','batata hervida'],
    'Tortilla de maiz':              ['corn tortilla','tortilla','taco shell'],
    'Tortilla de harina':            ['flour tortilla','wrap','flour tortilla'],
    'Quinoa (cocida)':               ['quinoa','cooked quinoa'],
    'Aceite de oliva':               ['olive oil','oil','extra virgin olive oil','evoo'],
    'Aguacate / Palta':              ['avocado','avo'],
    'Almendras':                     ['almonds','almond'],
    'Mani / Cacahuate':              ['peanuts','peanut','groundnut'],
    'Mantequilla de mani':           ['peanut butter','pb','nut butter'],
    'Nueces':                        ['walnuts','walnut','nuts'],
    'Aceite de coco':                ['coconut oil','coconut'],
    'Brocoli':                       ['broccoli','brocoli'],
    'Espinaca':                      ['spinach'],
    'Lechuga romana':                ['romaine lettuce','lettuce','romaine','salad'],
    'Pepino':                        ['cucumber'],
    'Tomate':                        ['tomato','tomatoes'],
    'Zanahoria':                     ['carrot','carrots'],
    'Cebolla':                       ['onion','onions'],
    'Ajo':                           ['garlic','garlic clove'],
    'Maiz (grano)':                  ['corn','sweet corn','corn kernel'],
    'Frijoles negros (cocidos)':     ['black beans','beans','cooked black beans'],
    'Lentejas (cocidas)':            ['lentils','cooked lentils'],
    'Manzana':                       ['apple','apples'],
    'Banana / Platano':              ['banana','plantain','bananas'],
    'Naranja':                       ['orange','oranges'],
    'Mango':                         ['mango','mangoes'],
    'Fresas / Frutillas':            ['strawberries','strawberry'],
    'Arandanos':                     ['blueberries','blueberry','cranberry','cranberries'],
    'Pina':                          ['pineapple','pine apple'],
    'Proteina en polvo (whey)':      ['whey protein','protein powder','protein shake','whey'],
    'Proteina en polvo (planta)':    ['plant protein','vegan protein','plant based protein'],
    'Huevos revueltos':              ['scrambled eggs','scrambled'],
    // Caribbean / Puerto Rican
    'Platano maduro':                ['platano','platano maduro','ripe plantain','plantain','maduros','tajadas'],
    'Platano maduro (al horno)':     ['platano','platano maduro','ripe plantain','plantain','maduros','amarillos al horno'],
    'Platano verde':                 ['platano verde','green plantain','verde'],
    'Platano verde (hervido)':       ['platano verde','green plantain','boiled plantain','verde hervido','guineo verde'],
    'Tostones':                      ['tostones','toston','patacones'],
    'Yuca cocida':                   ['yuca','cassava','cooked cassava','mandioca','tapioca root'],
    'Yautia cocida':                 ['yautia','taro','dasheen','taro root','malanga amarilla'],
    'Malanga cocida':                ['malanga','taro blanco','malanga blanca','cooked malanga'],
    'Calabaza tropical':             ['calabaza','pumpkin','tropical pumpkin','west indian pumpkin','auyama','zapallo'],
    'Panapen / Pan de fruta':        ['panapen','panapén','breadfruit','pan de fruta','buen pan'],
    'Gandules cocidos':              ['gandules','pigeon peas','gandules verdes','cooked pigeon peas','gandur'],
    'Habichuelas rosadas':           ['habichuelas','habichuelas rosadas','pink beans','red beans','habichuelas guisadas','frijoles rosados'],
    'Habichuelas negras':            ['black beans','habichuelas negras','frijoles negros'],
    'Guayaba':                       ['guayaba','guava','guava fruit'],
    'Guanabana / Soursop':           ['guanabana','guanábana','soursop','graviola','anón'],
    'Mamey sapote':                  ['mamey','mamey sapote','zapote mamey'],
    'Acerola':                       ['acerola','west indian cherry','barbados cherry','cereza de puerto rico'],
    // Vegetables
    'Esparragos':                    ['esparragos','asparagus','green asparagus'],
    'Coliflor':                      ['coliflor','cauliflower'],
    'Repollo / Col':                 ['repollo','col','cabbage','green cabbage','white cabbage'],
    'Remolacha':                     ['remolacha','beet','beets','betabel','beetroot'],
    'Pimientos / Aji dulce':         ['pimientos','aji dulce','bell pepper','sweet pepper','pimento','capsicum','ají'],
    'Berenjenas':                    ['berenjenas','eggplant','aubergine','berenjena'],
    'Kale / Col rizada':             ['kale','col rizada','rúcula','collard greens','lacinato kale'],
    'Setas / Hongos':                ['setas','hongos','mushrooms','champiñones','portobello','button mushrooms'],
    'Setas / Hongos (cocidos)':      ['setas','hongos','mushrooms','champiñones','cooked mushrooms','hongos salteados'],
    'Repollo de Bruselas (organico)': ['brussels sprouts','repollitos','coles de bruselas'],
    'Repollo de Bruselas (hervido)':  ['brussels sprouts','repollitos','coles de bruselas','boiled brussels sprouts'],
    'Apio (celery)':                 ['apio','celery','apio españa','celery stalk'],
    // Fruits
    'Melocoton / Durazno':           ['melocoton','durazno','peach','peaches','melocotón'],
    'Cerezas':                       ['cerezas','cherries','cherry','sweet cherries'],
    'Frambuesas':                    ['frambuesas','raspberries','raspberry','red berries'],
    'Higos frescos':                 ['higos','figs','fresh figs','fig'],
    'Kiwi':                          ['kiwi','kiwifruit','kiwi fruit'],
    // Seeds
    'Semillas de chia':              ['chia','chia seeds','semillas chia','chía','chía seeds'],
    'Semillas de hemp':              ['hemp seeds','hemp','semillas hemp','proteina hemp','hemp hearts'],
    'Edamame':                       ['edamame','soybeans','soya beans','green soybeans'],
    // Protein
    'Sardinas (enlatadas)':          ['sardinas','sardines','canned sardines','sardines in oil'],
    'Ricotta':                       ['ricotta','requesón','ricotta cheese','queso ricotta'],
    'Yogurt natural (sin grasa)':    ['yogurt natural','plain yogurt','non fat yogurt','yogurt sin grasa','yogurt sin sabor'],
    // ── Costco / Warehouse branded aliases ───────────────────────────────────
    'Kirkland Chicken Breast (lata)':   ['kirkland chicken','kirkland chicken breast','kirkland canned chicken','pollo kirkland','kirkland pollo lata'],
    'Kirkland Albacore Tuna (agua)':    ['kirkland tuna','kirkland albacore','atun kirkland','kirkland atun','kirkland albacore tuna'],
    'Wild Planet Albacore Wild Tuna':   ['wild planet tuna','wild planet albacore','wild planet'],
    'Chicken of the Sea Tuna (agua)':   ['chicken of the sea','chicken sea tuna','chunk light tuna'],
    "Morey's Salmon Silvestre Sazonado":["moreys salmon","morey's salmon",'moreys wild salmon','wild alaskan salmon seasoned'],
    'Kirkland Steak Strips (jerky)':    ['kirkland jerky','kirkland steak strips','kirkland beef jerky','beef jerky kirkland'],
    'Kirkland Chicken Tenderloins':     ['kirkland tenderloins','kirkland chicken tenderloins','pollo tenderloins kirkland'],
    'Kirkland Greek Yogurt Orgánico':   ['kirkland greek yogurt','kirkland yogurt','yogurt kirkland','kirkland organic greek yogurt'],
    'Oikos Triple Zero Greek Yogurt':   ['oikos','oikos triple zero','oikos yogurt','triple zero yogurt','oikos greek'],
    'Chobani Protein Greek Yogurt':     ['chobani','chobani protein','chobani greek yogurt','chobani yogurt'],
    'Kirkland Chewy Protein Bar':       ['kirkland granola bar','kirkland chewy bar','kirkland protein granola'],
    'Kirkland Protein Bar':             ['kirkland protein bar','barra proteina kirkland','kirkland bar'],
    'FITCRUNCH Protein Bar':            ['fitcrunch','fit crunch','fitcrunch bar','fitcrunch protein'],
    'Nature Valley Protein Bar':        ['nature valley','nature valley protein','nature valley bar','barra nature valley'],
    'Pure Protein Bar':                 ['pure protein','pure protein bar','barra pure protein'],
    'BUILT Puff Protein Bar':           ['built bar','built puff','built protein bar'],
    'Premier Protein Shake 30g':        ['premier protein','premier protein shake','premier shake','batida premier protein'],
    'Vital Proteins Collagen Peptides': ['vital proteins','collagen peptides','vital proteins collagen','colageno vital proteins','peptidos colageno'],
    'Orgain Collagen Péptidos':         ['orgain collagen','orgain peptidos','orgain colageno','collagen orgain'],
    'Orgain Proteína Vegetal Powder':   ['orgain protein','orgain plant protein','orgain powder','polvo proteina orgain','orgain superfoods'],
    'Kirkland Peanut Butter Orgánico':  ['kirkland peanut butter','kirkland pb','mantequilla mani kirkland','kirkland mantequilla mani'],
    'Kirkland Almond Butter':           ['kirkland almond butter','mantequilla almendra kirkland','kirkland mantequilla almendra'],
    'Kirkland Mixed Nuts':              ['kirkland mixed nuts','kirkland nuts','nueces mixtas kirkland','mezcla nueces kirkland'],
    'Kirkland Super Large Peanuts':     ['kirkland peanuts','mani kirkland','kirkland mani','kirkland cacahuates'],
    'Seeds of Change Quinoa & Brown Rice':['seeds of change','seeds of change quinoa','quinoa brown rice seeds','seeds change arroz'],
    'Kirkland Ancient Grain Granola':   ['kirkland granola','kirkland ancient grain','granola kirkland','kirkland organic granola'],
    'Kirkland Soft Chewy Granola Bar':  ['kirkland granola bar chewy','kirkland soft bar','granola bar kirkland'],
    'Simple Mills Almond Flour Crackers':['simple mills','simple mills crackers','almond flour crackers','galletas simple mills'],
    'Kirkland Stir-Fry Vegetable Blend':['kirkland stir fry','kirkland vegetables','kirkland vegetable blend','vegetales kirkland','mezcla vegetales kirkland'],
    'Kirkland Organic Broccoli (frozen)':['kirkland broccoli','brocoli kirkland','kirkland frozen broccoli','kirkland brocoli organico'],
    'Kirkland Three Berry Blend':       ['kirkland berries','kirkland three berry','tres bayas kirkland','berry blend kirkland','mezcla bayas kirkland'],
    'Kirkland Organic Diced Tomatoes':  ['kirkland tomatoes','kirkland diced tomatoes','tomate kirkland','kirkland tomate organico'],
    'Kirkland Organic Strawberries (frozen)':['kirkland strawberries','fresas kirkland','kirkland fresas organicas','frozen strawberries kirkland'],
    'Kirkland Organic Blueberries (frozen)':['kirkland blueberries','arandanos kirkland','kirkland arandanos','frozen blueberries kirkland'],
    'Del Monte Green Beans (lata)':     ['del monte green beans','del monte','habichuelas del monte','green beans del monte','ejotes del monte'],
    'Repollo de Bruselas (orgánico)':   ['brussels sprouts','repollo bruselas','col bruselas','brussel sprouts organic'],
    'Kirkland Organic Coconut Water':   ['kirkland coconut water','agua coco kirkland','coconut water kirkland','kirkland agua coco'],
    'Vita Coco Coconut Water':          ['vita coco','vita coco coconut water','agua coco vita coco','vitacoco'],
    'Alani Nu Energy Drink':            ['alani nu','alani energy','alani nu energy','alani drink'],
    'Kirkland Sparkling Energy Drink':  ['kirkland energy drink','kirkland sparkling energy','energy drink kirkland'],
    'PRIME Hydration Drink':            ['prime hydration','prime drink','prime energy','logan paul prime'],
    'Pechuga a la plancha':          ['grilled chicken breast','grilled chicken'],
    'Mayonesa':                      ['mayo','mayonnaise'],
    'Mayonesa light':                ['light mayo','light mayonnaise','low fat mayo'],
    'Ketchup / Catsup':              ['ketchup','catsup','tomato ketchup'],
    'Mostaza amarilla':              ['yellow mustard','mustard'],
    'Mostaza Dijon':                 ['dijon mustard','dijon'],
    'Salsa de soya':                 ['soy sauce','soya sauce','tamari'],
    'Salsa Worcestershire':          ['worcestershire sauce','worcestershire'],
    'Salsa picante / hot sauce':     ['hot sauce','sriracha','tabasco','chili sauce'],
    'Salsa BBQ':                     ['bbq sauce','barbecue sauce','barbeque sauce'],
    'Salsa de tomate (marinara)':    ['marinara sauce','tomato sauce','pasta sauce','marinara'],
    'Aderezo ranch':                 ['ranch dressing','ranch'],
    'Aderezo cesar':                 ['caesar dressing','caesar salad dressing','caesar'],
    'Aderezo italiano':              ['italian dressing'],
    'Aderezo balsamico':             ['balsamic dressing','balsamic vinegar','balsamic'],
    'Vinagre de manzana':            ['apple cider vinegar','acv','vinegar'],
    'Crema agria':                   ['sour cream'],
    'Guacamole':                     ['guacamole','guac'],
    'Hummus':                        ['hummus','chickpea dip'],
    'Mermelada / Jelly':             ['jam','jelly','marmalade','fruit spread'],
    'Miel':                          ['honey','raw honey'],
    'Syrup / Jarabe de maple':       ['maple syrup','syrup','pancake syrup'],
    'Crema de cacahuate (PB)':       ['peanut butter','pb','nut butter'],
    'Nutella / Hazelnut spread':     ['nutella','hazelnut spread','chocolate spread','hazelnut'],
    // Beverages
    'Café negro':                    ['cafe negro','black coffee','coffee','cafe','café','plain coffee','brewed coffee','drip coffee'],
    'Café americano':                ['americano','cafe americano','coffee americano','long black'],
    'Café espresso':                 ['espresso','cafe espresso','shot of espresso','espresso shot'],
    'Café con leche':                ['cafe con leche','coffee with milk','white coffee','cafe au lait','coffee milk'],
    'Café latte':                    ['latte','cafe latte','coffee latte','cafe latte','flat white'],
    'Café capuchino':                ['cappuccino','capuchino','cappucino','cafe capuchino'],
    'Té negro (sin azúcar)':         ['black tea','te negro','te','tea','plain tea'],
    'Té verde (sin azúcar)':         ['green tea','te verde','matcha tea','matcha'],
    'Agua':                          ['water','agua','h2o','plain water'],
    'Jugo de naranja':               ['orange juice','oj','jugo naranja','jugo de naranja','fresh juice'],
    'Jugo de manzana':               ['apple juice','jugo manzana','jugo de manzana'],
    'Refresco / Soda':               ['soda','refresco','cola','coke','pepsi','sprite','gaseosa','fizzy drink'],
    'Refresco light / Diet':         ['diet soda','diet coke','diet pepsi','zero sugar','refresco light','light soda','zero coke'],
    'Bebida energética':             ['energy drink','bebida energetica','monster','red bull','bang'],
    'Leche de almendra':             ['almond milk','unsweetened almond milk','leche almendra'],
    'Leche de avena':                ['oat milk','oat drink','leche de avena','leche avena'],
    'Proteína shake (preparado)':    ['protein shake','shake','ready to drink protein','rtd protein'],
    // Fast food / restaurante
    'Hamburguesa sencilla (con pan)':   ['hamburguesa','burger','hamburger','plain burger'],
    'Cheeseburger / Hamburguesa con queso': ['cheeseburger','hamburguesa con queso','burger con queso'],
    'Hamburguesa doble con queso':      ['doble con queso','double cheeseburger','big mac','whopper','doble carne'],
    'Papas fritas':                     ['french fries','fries','papitas fritas','papas','patatas fritas'],
    'Nuggets de pollo':                 ['nuggets','chicken nuggets','nugets','mcnuggets'],
    'Pizza de queso (slice)':           ['pizza','cheese pizza','pizza queso','slice de pizza','pedazo de pizza'],
    'Pizza de pepperoni (slice)':       ['pepperoni pizza','pizza pepperoni'],
    'Hot dog completo (con pan)':       ['hot dog','hotdog','perro caliente','perrito'],
    'Taco de carne (crujiente)':        ['taco','tacos','crunchy taco','taco de carne'],
    'Burrito de pollo':                 ['burrito','chicken burrito','burrito de pollo'],
    'Quesadilla de pollo':              ['quesadilla','chicken quesadilla'],
    'Alitas Buffalo':                   ['alitas','wings','buffalo wings','chicken wings','alitas de pollo'],
    'Chicken tenders / Dedos de pollo': ['tenders','chicken tenders','chicken fingers','dedos de pollo','tiras de pollo'],
    'Sandwich de pollo (fast food)':    ['chicken sandwich','sandwich de pollo','mcchicken'],
    'Wrap de pollo':                    ['wrap','chicken wrap','wrap de pollo'],
    'Sub de pavo (6 pulgadas)':         ['subway','sub de pavo','turkey sub','sub','sandwich de pavo'],
    'Ensalada César con pollo':         ['caesar salad','ensalada cesar','ensalada con pollo','chicken caesar'],
    'Aros de cebolla':                  ['onion rings','aros cebolla'],
    // Comfort americano
    'Mac and cheese':                   ['mac and cheese','macarrones con queso','mac n cheese','macaroni and cheese'],
    'Lasaña de carne':                  ['lasagna','lasana','lasagna de carne'],
    'Espagueti con carne':              ['spaghetti','espaguetis','pasta con carne','spaghetti with meat'],
    'Puré de papa':                     ['mashed potatoes','pure de papa','majado de papa','mash'],
    'Sopa de pollo con fideos':         ['chicken noodle soup','sopa de pollo','sopa de fideos'],
    'Sopa de vegetales':                ['vegetable soup','sopa de verduras'],
    'Chili con carne':                  ['chili','chilli con carne'],
    'Meatloaf / Pastel de carne':       ['meatloaf','pastel de carne'],
    'Pollo rostizado (rotisserie)':     ['rotisserie chicken','pollo asado','pollo rostizado','pollo al horno'],
    'Grilled cheese / Sandwich de queso': ['grilled cheese','sandwich de queso','queso derretido'],
    'Sandwich BLT':                     ['blt','sandwich de tocineta','bacon sandwich'],
    'Sandwich PB&J':                    ['pbj','pb&j','peanut butter and jelly','sandwich de mantequilla de mani'],
    'Ensalada de atún (con mayonesa)':  ['tuna salad','ensalada de atun'],
    // Desayuno americano
    'Pancakes / Panqueques':            ['pancakes','panqueques','hotcakes','panquecas'],
    'Waffles':                          ['waffle','wafles','gofres'],
    'Tostada francesa / French toast':  ['french toast','tostada francesa','pan frances dulce'],
    'Bagel':                            ['bagel','bagels','rosca de pan'],
    'Croissant':                        ['croissant','cruasan','media luna','cangrejito'],
    'Donut glaseado':                   ['donut','dona','donas','doughnut','donut glaseado'],
    'Muffin de arándanos':              ['muffin','blueberry muffin','panquecito','mantecado de arandanos'],
    'Avena cocida (con agua)':          ['oatmeal cooked','avena cocida','avena hecha','avena preparada'],
    'Cereal Cheerios':                  ['cheerios','cereal cheerios'],
    'Granola':                          ['granola','musli','muesli'],
    'Huevo frito':                      ['fried egg','huevo frito','huevo estrellado'],
    'Hash browns / Papas doradas':      ['hash browns','hashbrown','papas doradas'],
    'Salchicha de desayuno':            ['breakfast sausage','salchicha desayuno','sausage links'],
    // Snacks y dulces
    'Papitas / Potato chips':           ['chips','potato chips','papitas','lays','papas de bolsa'],
    'Tortilla chips / Nachos (solos)':  ['tortilla chips','doritos','nachos solos','totopos'],
    'Nachos con queso':                 ['nachos','nachos con queso','nacho cheese'],
    'Pretzels':                         ['pretzel','pretzels'],
    'Palomitas de maíz (con mantequilla)': ['popcorn','palomitas','pop corn','rositas de maiz'],
    'Galletas saladas (soda crackers)': ['soda crackers','export soda','galletas de soda','saltines','crackers'],
    'Galletas María':                   ['galletas maria','maria cookies'],
    'Galleta de chocolate chip':        ['chocolate chip cookie','galleta de chocolate','cookie'],
    'Brownie':                          ['brownie','brownies'],
    'Cheesecake':                       ['cheesecake','pastel de queso','tarta de queso','flan de queso'],
    'Pastel de manzana / Apple pie':    ['apple pie','pie de manzana','tarta de manzana'],
    'Helado de chocolate':              ['chocolate ice cream','helado chocolate','mantecado de chocolate'],
    'Chocolate con leche (barra)':      ['chocolate bar','barra de chocolate','hershey','milk chocolate'],
    // Puerto Rico adicionales
    'Arroz blanco con habichuelas':     ['arroz con habichuelas','arroz y habichuelas','rice and beans','arroz habichuelas'],
    'Serenata de bacalao':              ['serenata','serenata de bacalao'],
    'Bacalao guisado':                  ['bacalao guisado','codfish stew'],
    'Ensalada de coditos':              ['coditos','ensalada de coditos','macaroni salad'],
    'Ensalada de papa':                 ['potato salad','ensalada de papa'],
    'Guineítos en escabeche':           ['guineitos','guineos en escabeche','green banana escabeche'],
    'Pinchos de pollo':                 ['pincho de pollo','pinchos','chicken skewer','chicken kabob'],
    'Pinchos de cerdo':                 ['pincho de cerdo','pork skewer','pork kabob'],
    'Chicharrón de pollo':              ['chicharron de pollo','chicharrones de pollo','fried chicken chunks'],
    'Chicharrón de cerdo':              ['chicharron','chicharrones','pork rinds','pork cracklings'],
    'Carne frita de cerdo':             ['carne frita','masitas de cerdo','fried pork chunks'],
    'Bistec empanizado':                ['bistec empanado','breaded steak','milanesa'],
    'Churrasco (con chimichurri)':      ['churrasco','skirt steak','entrana'],
    'Camarones al ajillo':              ['camarones al ajillo','garlic shrimp','camarones en ajo'],
    'Arroz con calamares':              ['arroz con calamares','arroz negro','squid rice'],
    'Arroz chino boricua (frito)':      ['arroz chino','arroz frito','fried rice','arroz frito con cerdo'],
    'Salchichas guisadas (de lata)':    ['salchichas guisadas','salchichas de lata','vienna sausage','salchichas vienna'],
    'Corned beef guisado':              ['corned beef','corn beef','carne bif'],
    'Jamonilla / Spam (frita)':         ['spam','jamonilla','spam frito'],
    'Morcilla':                         ['morcilla','blood sausage'],
    'Longaniza':                        ['longaniza','longanisa'],
    'Salchichón':                       ['salchichon','salami boricua'],
    'Revoltillo con jamón':             ['revoltillo','revoltillo de huevo','scrambled eggs with ham'],
    'Pan de agua':                      ['pan de agua','water bread','pan criollo'],
    'Tostada con mantequilla (pan sobao)': ['tostada con mantequilla','tostada','toast with butter'],
    'Sandwich de jamón y queso':        ['sandwich de jamon y queso','ham and cheese','sandwich de mezcla'],
    'Sandwich cubano':                  ['cubano','cuban sandwich','sandwich cubano'],
    'Arepas de coco':                   ['arepas','arepa de coco','coconut arepa'],
    'Avena caliente (con leche y azúcar)': ['avena con leche','avena caliente','oatmeal with milk'],
    'Farina (crema de trigo)':          ['farina','crema de trigo','cream of wheat'],
    'Batida de frutas (con leche)':     ['batida','batido de frutas','smoothie','fruit shake','frappé de frutas'],
    'Limber de coco':                   ['limber','limber de coco'],
    'Piragua':                          ['piragua','snow cone','raspao'],
    'Coquito':                          ['coquito','coquito navideno'],
    'Malta India':                      ['malta','malta india','malt beverage'],
    // Quesos, embutidos y proteínas
    'Queso americano (slice)':          ['american cheese','queso americano','queso amarillo','cheese slice'],
    'Queso suizo':                      ['swiss cheese','queso suizo'],
    'Queso crema / Cream cheese':       ['cream cheese','queso crema','philadelphia'],
    'Tocineta de pavo / Turkey bacon':  ['turkey bacon','tocineta de pavo','bacon de pavo'],
    'Pepperoni':                        ['pepperoni','peperoni'],
    'Salami':                           ['salami'],
    'Atún en aceite':                   ['tuna in oil','atun en aceite'],
    'Surimi / Cangrejo imitación':      ['surimi','imitation crab','carne de cangrejo','kanikama'],
    // Bebidas adicionales
    'Leche 2%':                         ['2 percent milk','leche 2','reduced fat milk','leche semidescremada'],
    'Chocolate caliente':               ['hot chocolate','chocolate caliente','cocoa','hot cocoa'],
};

// The curated list states it in the name where it matters: "Arroz blanco
// (cocido)", "Avena (cruda)", "Pechuga de pollo (cruda)". So the state is READ
// OFF the name rather than hand-annotated onto 275 rows — nothing is asserted
// that the row did not already say, and a row that says nothing still says
// nothing. The handful of rows carrying an explicit `state` are the ones whose
// name CANNOT say it: canned tuna and deli ham are 'na', because there is no
// raw-or-cooked answer to give, and without that they would be asked forever.
const localFoodWithState = (f) => ({ ...f, state: f.state || FoodState.fromName(f.name) });

function searchLocalFoods(q) {
    const normQ = normalizeStr(q);
    const terms = normQ.split(/\s+/).filter(Boolean);
    const scored = LOCAL_FOODS
        .map(f => {
            const aliasKey = Object.keys(FOOD_ALIASES).find(k => normalizeStr(k) === normalizeStr(f.name));
            const aliases  = aliasKey ? FOOD_ALIASES[aliasKey] : [];
            const normAliases = aliases.map(a => normalizeStr(a));
            const hay = normalizeStr(f.name + ' ' + (f.brand || '') + ' ' + aliases.join(' '));
            const matches = terms.every(t => hay.includes(t));
            if (!matches) return null;

            const normName = normalizeStr(f.name);
            let score = 1;
            // Exact alias match is just as good as an exact name match
            if (normName === normQ || normAliases.includes(normQ)) score = 10;
            else if (normName.startsWith(normQ)) score = 7;
            else if (normAliases.some(a => a.startsWith(normQ))) score = 6;
            else if (normName.includes(normQ)) score = 4;
            else if (normAliases.some(a => a.includes(normQ))) score = 2;
            return { food: f, score };
        })
        .filter(Boolean)
        .sort((a, b) => b.score - a.score);
    return scored.map(s => localFoodWithState(s.food)).slice(0, 10);
}

// Rerank a list of external food items so that results whose *name* closely
// matches the user's query float to the top.  This prevents recipes and
// packaged products that merely *contain* the keyword from burying the
// plain food item the user actually searched for.
function rankByNameRelevance(items, q) {
    const normQ = normalizeStr(q);
    const firstWord = normQ.split(/\s+/)[0];
    return items.map(f => {
        const normName = normalizeStr(f.name);
        let score = 0;
        if (normName === normQ)                              score = 10; // exact
        else if (normName.startsWith(normQ))                score = 8;  // name starts with full query
        else if (normName.split(/\s+/)[0] === firstWord)    score = 6;  // first word matches
        else if (normName.startsWith(firstWord))            score = 4;  // name starts with first keyword
        else if (normName.includes(normQ))                  score = 2;  // query somewhere in name
        else                                                score = 1;  // keyword buried deep
        return { ...f, _score: score };
    }).sort((a, b) => b._score - a._score).map(({ _score, ...f }) => f);
}

// Resolve a single ingredient name to verified per-100g macros, used by the
// meal recommender to ground the LLM's suggestions in real database numbers.
// Tries the curated local DB and shared library first (instant), then USDA.
// Returns { name, per100:{cal,protein,carbs,fat} } or null if no confident match.
// Preparation / packaging / connector words that don't change a food's identity.
// Stripped to build a simplified query so "Yogur griego natural" still finds
// "Yogurt griego" and "Atún enlatado en agua" still finds "Atún".
const INGREDIENT_STOPWORDS = new Set([
    'natural','cocido','cocida','cocidos','cocidas','crudo','cruda','asado','asada',
    'frito','frita','hervido','hervida','enlatado','enlatada','enlatados','enlatadas',
    'fresco','fresca','congelado','congelada','maduro','madura','light','descremado',
    'descremada','desnatado','desnatada','entero','entera','magro','magra','plancha','vapor','horneado','horneada',
    'piel','hueso','en','al','a','la','el','los','las','de','del','con','y','o','sin',
]);
const simplifyIngredient = (q) => normalizeStr(q).split(/\s+/).filter(w => w && !INGREDIENT_STOPWORDS.has(w)).join(' ');

async function resolveIngredientMacros(query) {
    const q = (query || '').trim();
    if (!q || q.length < 2) return null;
    const simplified = simplifyIngredient(q);
    const firstTerm  = (simplified || normalizeStr(q)).split(/\s+/)[0] || '';

    // 1 ── Curated local DB (instant, Spanish-friendly, USDA-quality). Try the full
    //      phrase first, then the simplified (qualifier-stripped) phrase.
    for (const term of [q, simplified]) {
        if (!term) continue;
        const local = searchLocalFoods(term);
        if (local.length) {
            const f = local[0];
            return { name: f.name, per100: { cal: f.cal100, protein: f.p100, carbs: f.c100, fat: f.f100 } };
        }
    }

    // 2 ── Shared community food library (Mongo, per-100g). Keep ALL-term matching
    //      (noisy/branded data — looser matching invites false positives).
    try {
        const terms   = normalizeStr(q).split(/\s+/).filter(Boolean);
        const pattern = terms.map(t => `(?=.*${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`).join('');
        // A library food's numbers are FOR the amount it was logged with, not per 100 g. Only one with
        // a MASS amount ("10 oz") can be turned into a true per-100 g; anything else ("5 huevos", or no
        // recorded amount) cannot, and is skipped here rather than inflating the caller's gram maths.
        const docs = await FoodLibrary.find({ nameNorm: new RegExp(pattern, 'i') }).sort({ timesUsed: -1 }).limit(5);
        for (const doc of docs) {
            const b = libraryBasis(doc);
            if (b.kind === 'per100') return { name: doc.name, per100: b.per100 };
        }
    } catch (_) { /* non-blocking */ }

    // 3 ── USDA FoodData Central — Foundation + SR Legacy only (generic whole foods).
    //      FNDDS/Survey is excluded: it carries restaurant/branded items that caused
    //      false matches like "papa" → "Papa John's Pizza".
    try {
        const usdaKey = process.env.USDA_API_KEY || 'DEMO_KEY';
        const url = `https://api.nal.usda.gov/fdc/v1/foods/search?api_key=${usdaKey}&query=${encodeURIComponent(q)}&pageSize=5&dataType=Foundation,SR%20Legacy&nutrients=1008,1003,1005,1004`;
        const r = await fetch(url, { signal: AbortSignal.timeout(7000) });
        const data = await r.json();
        const ranked = rankByNameRelevance(
            (data.foods || [])
                .filter(f => f.description?.trim())
                .map(f => {
                    const get = id => f.foodNutrients?.find(n => n.nutrientId === id)?.value || 0;
                    return { name: f.description.trim(), cal100: Math.round(get(1008)), p100: get(1003), c100: get(1005), f100: get(1004) };
                })
                .filter(f => f.cal100 > 0),
            q
        );
        // Relevance guard: only accept if the matched name actually contains the core
        // term — prevents a weak fuzzy hit from passing as verified.
        const top = ranked[0];
        if (top && firstTerm && normalizeStr(top.name).includes(firstTerm)) {
            return { name: top.name, per100: { cal: top.cal100, protein: top.p100, carbs: top.c100, fat: top.f100 } };
        }
    } catch (_) { /* non-blocking */ }

    return null;
}

// POST /api/food-library — upsert a food into the shared platform library
// The amount a food's numbers describe, from untrusted input. Both halves or neither:
// "10" with no unit, or a unit with no amount, says nothing usable, so it is stored as unknown.
const cleanServing = (amount, unit) => {
    const a = Number(amount);
    const u = typeof unit === 'string' ? unit.trim().slice(0, 30) : '';
    return (Number.isFinite(a) && a > 0 && a <= 100000 && u)
        ? { servingAmount: FoodScale.clean(a), servingUnit: u }   // not rounded — § 62
        : { servingAmount: 0, servingUnit: '' };
};

/**
 * Write to the SHARED food library.
 *
 * Anyone may ADD a food nobody has entered yet — that is how the library grew to its
 * current size and it should keep growing. But until now anyone could also OVERWRITE
 * an existing food's numbers just by logging it: one client typing 3000 calories for
 * "Arroz blanco" silently changed what every other client sees in their autocomplete,
 * and nothing in the app could put it back. The shared library is the one piece of
 * data here that every client reads and every client could write.
 *
 * So: creating is open, CHANGING an existing entry is the superadmin's alone. A
 * non-admin save of a food that already exists still counts the use (the popularity
 * ranking stays honest) and leaves the numbers untouched.
 *
 * The return value says which of the three happened, so a caller can tell the user
 * the truth instead of "✓ saved" over a write that did nothing.
 */
const upsertSharedFood = async (food, isAdmin) => {
    const name = String(food?.name || '').trim();
    if (!name) return { ok: false, reason: 'name' };
    const nameNorm = normalizeStr(name);
    const existing = await FoodLibrary.findOne({ nameNorm });

    if (existing && !isAdmin) {
        // A non-admin cannot change the numbers — but a food nobody has stated a
        // weighing state for is a hole in the data, and the client logging it is
        // the one person who knows. So an ANSWER is accepted where there is none;
        // it can still never overwrite one somebody already gave.
        const fill = (!existing.state && cleanFoodState(food.state))
            ? { state: cleanFoodState(food.state) } : {};
        await FoodLibrary.updateOne({ _id: existing._id },
            { $inc: { timesUsed: 1 }, ...(Object.keys(fill).length ? { $set: fill } : {}) });
        return { ok: true, created: false, changed: false, counted: true,
            filledState: Boolean(fill.state), id: existing._id };
    }

    // The serving is ALWAYS written, even when absent: this call replaces the macros, and
    // macros from an older app (no serving) must not keep a stale serving from the
    // previous writer — that would pair new numbers with an old amount.
    const serving = cleanServing(food.servingAmount, food.servingUnit);
    const doc = await FoodLibrary.findOneAndUpdate(
        { nameNorm },
        {
            $set: { name, nameNorm, calories: +food.calories || 0, protein: +food.protein || 0,
                    carbs: +food.carbs || 0, fat: +food.fat || 0, ...serving,
                    state: cleanFoodState(food.state), updatedAt: new Date() },
            $inc: { timesUsed: 1 },
        },
        { upsert: true, new: true },
    );
    return { ok: true, created: !existing, changed: !!existing, counted: true, id: doc._id };
};

app.post('/api/food-library', authenticateToken, async (req, res) => {
    try {
        if (!req.body?.name?.trim()) return res.status(400).json({ error: 'Name required' });
        const r = await upsertSharedFood(req.body, await isSuperadmin(req));
        res.json({ ok: true, created: r.created, changed: r.changed, filledState: r.filledState });
    } catch (e) {
        console.error('Food library save error:', e.message);
        res.status(500).json({ error: e.message });
    }
});

// ── The shared library, for the superadmin ────────────────────────────────────
// Until now nothing in the app could correct or remove a shared food. These three
// routes are that missing half. Superadmin only: this data is read by every client.

// Every food in the platform, whoever entered it.
//
// Two collections hold user-entered foods and they were never visible in one
// place: FoodLibrary, which every client searches, and PersonalFoodLibrary,
// which is one client's private shelf. A wrong number on either reaches a real
// person's diary, so the superadmin sees both here, in one list, with who
// entered it and when — `scope` narrows it, `sort` decides where to resume.
//
// The two schemas disagree on one field name (servingAmount vs servingSize);
// that is flattened here so the screen does not have to care, and unflattened
// again on save.
const ADMIN_FOOD_SORTS = {
    used:    (a, b) => (b.timesUsed || 0) - (a.timesUsed || 0) || a.name.localeCompare(b.name),
    updated: (a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0),
    stale:   (a, b) => new Date(a.updatedAt || 0) - new Date(b.updatedAt || 0),
    created: (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0),
    name:    (a, b) => a.name.localeCompare(b.name),
};
const ADMIN_FOOD_LIMIT = 1500;

app.get('/api/admin/foods', authenticateToken, requireSuperadmin, async (req, res) => {
    try {
        const q = String(req.query.q || '').trim();
        const scope = ['all', 'shared', 'personal'].includes(String(req.query.scope))
            ? String(req.query.scope) : 'all';
        const sort = ADMIN_FOOD_SORTS[String(req.query.sort)] ? String(req.query.sort) : 'used';

        // Escape before it reaches RegExp: a search for "100% whey (vainilla)" is a
        // perfectly ordinary thing to type and must not be read as a pattern.
        const esc = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const rx = q ? new RegExp(esc(normalizeStr(q))) : null;

        const out = [];
        if (scope !== 'personal') {
            const shared = await FoodLibrary.find(rx ? { nameNorm: rx } : {}).limit(ADMIN_FOOD_LIMIT).lean();
            shared.forEach((f) => out.push({ ...f, kind: 'shared', owner: null }));
        }
        if (scope !== 'shared') {
            // PersonalFoodLibrary has no nameNorm, so the same accent-insensitive
            // match is done in memory rather than making clients' rows searchable
            // only when they happen to be typed with the right accents.
            const personal = await PersonalFoodLibrary.find({}).limit(ADMIN_FOOD_LIMIT)
                .populate('clientId', 'name lastName email').lean();
            personal
                .filter((f) => !rx || rx.test(normalizeStr(f.name || '')))
                .forEach((f) => {
                    const u = f.clientId && typeof f.clientId === 'object' ? f.clientId : null;
                    out.push({
                        ...f,
                        kind: 'personal',
                        // Flattened to the shared library's field name.
                        servingAmount: f.servingSize,
                        owner: u ? {
                            _id: String(u._id),
                            name: `${u.name || ''} ${u.lastName || ''}`.trim() || u.email || 'Cliente',
                            email: u.email || '',
                        } : null,
                    });
                });
        }

        out.sort(ADMIN_FOOD_SORTS[sort]);
        res.json({
            foods: out.slice(0, ADMIN_FOOD_LIMIT),
            total: out.length,
            counts: {
                all:      out.length,
                shared:   out.filter((f) => f.kind === 'shared').length,
                personal: out.filter((f) => f.kind === 'personal').length,
            },
            truncated: out.length > ADMIN_FOOD_LIMIT,
        });
    } catch (e) {
        console.error('Error listing foods:', e);
        res.status(500).json({ message: 'Error cargando los alimentos.' });
    }
});

app.put('/api/admin/foods/:id', authenticateToken, requireSuperadmin, async (req, res) => {
    try {
        const food = await FoodLibrary.findById(req.params.id);
        if (!food) return res.status(404).json({ message: 'Alimento no encontrado.' });
        const b = req.body || {};
        if (b.name !== undefined) {
            const name = String(b.name).trim();
            if (!name) return res.status(400).json({ message: 'El alimento necesita un nombre.' });
            const nameNorm = normalizeStr(name);
            // nameNorm is uniquely indexed: renaming onto another food would throw a
            // duplicate-key error, so say what happened instead of a 500.
            if (nameNorm !== food.nameNorm && await FoodLibrary.exists({ nameNorm })) {
                return res.status(409).json({ message: `Ya existe un alimento llamado "${name}".` });
            }
            food.name = name;
            food.nameNorm = nameNorm;
        }
        ['calories', 'protein', 'carbs', 'fat'].forEach((k) => {
            if (b[k] !== undefined) food[k] = Math.max(0, Number(b[k]) || 0);
        });
        if (b.state !== undefined) food.state = cleanFoodState(b.state);
        if (b.servingAmount !== undefined || b.servingUnit !== undefined) {
            const serving = cleanServing(
                b.servingAmount !== undefined ? b.servingAmount : food.servingAmount,
                b.servingUnit   !== undefined ? b.servingUnit   : food.servingUnit);
            food.servingAmount = serving.servingAmount;
            food.servingUnit   = serving.servingUnit;
        }
        food.updatedAt = new Date();
        await food.save();
        res.json(food.toObject());
    } catch (e) {
        console.error('Error updating shared food:', e);
        res.status(500).json({ message: 'Error guardando el alimento.' });
    }
});

// ── The same two powers over a client's PRIVATE shelf ────────────────────
// A personal food is one client's, and ordinarily only they may touch it (see
// /api/personal-foods/:id, which scopes by req.user.id). The superadmin needs
// the correction power here too: a client who saved "Avena 1,200 kcal" is
// quietly eating wrong numbers every day and cannot be expected to spot it.
//
// Deliberately NOT merged into the shared library — fixing somebody's private
// entry must not publish it to everyone.
app.put('/api/admin/personal-foods/:id', authenticateToken, requireSuperadmin, async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(String(req.params.id || '')))
            return res.status(404).json({ message: 'Alimento no encontrado.' });
        const food = await PersonalFoodLibrary.findById(req.params.id);
        if (!food) return res.status(404).json({ message: 'Alimento no encontrado.' });
        const b = req.body || {};
        if (b.name !== undefined) {
            const name = String(b.name).trim();
            if (!name) return res.status(400).json({ message: 'El alimento necesita un nombre.' });
            // { clientId, name } is uniquely indexed, so renaming onto another of
            // this client's foods would throw a duplicate key rather than save.
            if (name !== food.name && await PersonalFoodLibrary.exists({ clientId: food.clientId, name })) {
                return res.status(409).json({ message: `Ese cliente ya tiene un alimento llamado "${name}".` });
            }
            food.name = name;
        }
        ['calories', 'protein', 'carbs', 'fat'].forEach((k) => {
            if (b[k] !== undefined) food[k] = Math.max(0, FoodScale.clean(b[k]));
        });
        if (b.state !== undefined) food.state = cleanFoodState(b.state);
        // The screen speaks the shared library's field name; this shelf calls it
        // servingSize. Accept either so the one editor can drive both.
        const amount = b.servingAmount !== undefined ? b.servingAmount
            : (b.servingSize !== undefined ? b.servingSize : undefined);
        if (amount !== undefined || b.servingUnit !== undefined) {
            const serving = cleanServing(
                amount !== undefined ? amount : food.servingSize,
                b.servingUnit !== undefined ? b.servingUnit : food.servingUnit);
            // 0 / '' means "not known"; this shelf's default has always been 100 g.
            food.servingSize = serving.servingAmount || 100;
            food.servingUnit = serving.servingUnit || 'g';
        }
        food.updatedAt = new Date();
        await food.save();
        const out = food.toObject();
        res.json({ ...out, kind: 'personal', servingAmount: out.servingSize });
    } catch (e) {
        console.error('Error updating personal food:', e);
        res.status(500).json({ message: 'Error guardando el alimento.' });
    }
});

app.delete('/api/admin/personal-foods/:id', authenticateToken, requireSuperadmin, async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(String(req.params.id || '')))
            return res.status(404).json({ message: 'Alimento no encontrado.' });
        const food = await PersonalFoodLibrary.findByIdAndDelete(req.params.id);
        if (!food) return res.status(404).json({ message: 'Alimento no encontrado.' });
        res.json({ message: 'Eliminado', name: food.name });
    } catch (e) {
        console.error('Error deleting personal food:', e);
        res.status(500).json({ message: 'Error eliminando el alimento.' });
    }
});

// A real delete, not an archive: a wrong shared food is noise in every client's
// autocomplete, and the thing to do with it is make it stop existing. Nothing
// already logged is touched — a day's foods are copies, not references.
app.delete('/api/admin/foods/:id', authenticateToken, requireSuperadmin, async (req, res) => {
    try {
        const food = await FoodLibrary.findByIdAndDelete(req.params.id);
        if (!food) return res.status(404).json({ message: 'Alimento no encontrado.' });
        res.json({ message: 'Eliminado', name: food.name });
    } catch (e) {
        console.error('Error deleting shared food:', e);
        res.status(500).json({ message: 'Error eliminando el alimento.' });
    }
});

// GET /api/food-library?q= — search shared food library; returns [{name,calories,protein,carbs,fat}]
app.get('/api/food-library', authenticateToken, async (req, res) => {
    try {
        const q = (req.query.q || '').trim();
        let results;
        if (!q) {
            results = await FoodLibrary.find().sort({ timesUsed: -1 }).limit(12);
        } else {
            const normQ = normalizeStr(q);
            // Build a regex that requires each search term to appear somewhere in nameNorm
            const terms = normQ.split(/\s+/).filter(Boolean);
            const pattern = terms.map(t => `(?=.*${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`).join('');
            const regex = new RegExp(pattern, 'i');
            results = await FoodLibrary.find({ nameNorm: regex }).sort({ timesUsed: -1 }).limit(10);
        }
        res.json(results.map(f => ({
            name: f.name, calories: f.calories, protein: f.protein, carbs: f.carbs, fat: f.fat,
            servingAmount: f.servingAmount || 0, servingUnit: f.servingUnit || '',
            state: f.state || '',
        })));
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// A community-library food as a /api/food-search result.
//
// Search results are "per 100 g" (cal100…), but a library food holds the numbers for
// whatever amount its last logger ate. Passing them through as cal100 was the bug: a
// food logged as 10 oz showed up as "per 100 g". Now:
//   · base is a MASS (g / oz / lb / kg): converted to a true per-100 g, so every client —
//     including older apps that only read cal100 — scales it correctly;
//   · base is anything else (5 huevos, 1 taza) or unknown: it cannot be expressed per 100 g,
//     so the absolute numbers go out with the amount they are for (baseAmount/baseUnit) and
//     a client that understands them scales from there. cal100 is still the raw number, which
//     is exactly what older apps always did with it.
const MASS_G = { g: 1, gr: 1, gramo: 1, gramos: 1, oz: 28.3495, onza: 28.3495, onzas: 28.3495,
                 lb: 453.592, lbs: 453.592, libra: 453.592, libras: 453.592, kg: 1000, kilo: 1000, kilos: 1000 };
const libraryFoodToSearchResult = (f) => {
    const amt = f.servingAmount || 0;
    const unit = (f.servingUnit || '').trim();
    const gPer = MASS_G[normalizeStr(unit).replace(/\./g, '')];
    const out = { name: f.name, brand: null, serving: 100, fromLibrary: true, state: f.state || '',
                  calories: f.calories || 0, protein: f.protein || 0, carbs: f.carbs || 0, fat: f.fat || 0 };
    if (amt > 0 && unit) { out.baseAmount = amt; out.baseUnit = unit; }
    if (amt > 0 && gPer) {
        const k = 100 / (amt * gPer);
        out.cal100 = Math.round((f.calories || 0) * k);
        out.p100 = Math.round((f.protein || 0) * k * 10) / 10;
        out.c100 = Math.round((f.carbs || 0) * k * 10) / 10;
        out.f100 = Math.round((f.fat || 0) * k * 10) / 10;
    } else {
        out.cal100 = f.calories || 0; out.p100 = f.protein || 0; out.c100 = f.carbs || 0; out.f100 = f.fat || 0;
    }
    return out;
};

// Open Food Facts returns `brands` as an array of language-tagged strings
// ("xx:carrefour"). Shown raw, that prefix leaks into the UI under the food's
// name. Tolerates the legacy comma-separated string too.
const offBrandName = (b) => {
    const raw = Array.isArray(b) ? String(b[0] ?? '') : (typeof b === 'string' ? b.split(',')[0] : '');
    return raw.replace(/^[a-z]{2}:/i, '').trim() || null;
};

app.get('/api/food-search', authenticateToken, async (req, res) => {
    const q = (req.query.q || '').trim();
    if (!q || q.length < 2) return res.json([]);

    // 1 ── Curated local DB (instant, no network)
    const localMatches = searchLocalFoods(q);
    const seenNames    = new Set(localMatches.map(f => normalizeStr(f.name)));

    // 2 ── Shared community library (foods logged by platform users)
    let libraryMatches = [];
    try {
        const normQ   = normalizeStr(q);
        const terms   = normQ.split(/\s+/).filter(Boolean);
        const pattern = terms.map(t => `(?=.*${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`).join('');
        const libDocs = await FoodLibrary.find({ nameNorm: new RegExp(pattern, 'i') })
            .sort({ timesUsed: -1 }).limit(8);
        libraryMatches = libDocs
            .filter(f => !seenNames.has(normalizeStr(f.name)))
            .map(f => libraryFoodToSearchResult(f));
        libraryMatches.forEach(f => seenNames.add(normalizeStr(f.name)));
    } catch (_) { /* non-blocking */ }

    // If local + library gives very strong coverage, skip external APIs
    if (localMatches.length + libraryMatches.length >= 10) {
        return res.json([...localMatches, ...libraryMatches].slice(0, 16));
    }

    // ─── Dedup helper (shared across all tiers) ───────────────────────────────
    const addUnique = (arr, src, limit) => {
        let added = 0;
        for (const f of src) {
            if (added >= limit) break;
            const key = normalizeStr(f.name);
            if (!seenNames.has(key)) { seenNames.add(key); arr.push(f); added++; }
        }
    };

    // ─── Open Food Facts search (Search-a-licious API) ────────────────────────
    // The legacy /cgi/search.pl endpoint is gone — it answers 503 behind an
    // account requirement — so the server queries the modern search API instead.
    // Note: `brands` is an array here (comma string on the legacy endpoint), its
    // entries carry a language prefix ("xx:carrefour") that must be stripped
    // before display, and some hits only carry energy in kJ — converted at
    // 4.184 kJ/kcal.
    const searchOffProducts = async (pageSize) => {
        const url = `https://search.openfoodfacts.org/search?q=${encodeURIComponent(q)}&page_size=${pageSize}&fields=product_name,nutriments,brands,serving_quantity`;
        const r = await fetch(url, { signal: AbortSignal.timeout(7000) });
        const data = await r.json();
        return (data.hits || [])
            .filter(p => p.product_name?.trim())
            .map(p => {
                const nu = p.nutriments || {};
                return {
                    name:    p.product_name.trim(),
                    brand:   offBrandName(p.brands),
                    serving: parseFloat(p.serving_quantity) || 100,
                    cal100:  Math.round(nu['energy-kcal_100g'] || nu['energy-kcal'] || (nu['energy-kj_100g'] ? nu['energy-kj_100g'] / 4.184 : 0)),
                    p100:    parseFloat((nu.proteins_100g      || 0).toFixed(1)),
                    c100:    parseFloat((nu.carbohydrates_100g || 0).toFixed(1)),
                    f100:    parseFloat((nu.fat_100g           || 0).toFixed(1)),
                };
            })
            .filter(f => f.cal100 > 0);
    };

    // 3 ── Nutritionix  — industry-standard fitness nutrition database, same source
    //      used by Lose It!, Under Armour, and dozens of other fitness apps.
    //      Common foods use USDA-quality data; branded foods use manufacturer data.
    //      Get your free API keys at https://developer.nutritionix.com/ (500 req/day free).
    //      Set env vars: NUTRITIONIX_APP_ID  and  NUTRITIONIX_APP_KEY
    const nixId  = process.env.NUTRITIONIX_APP_ID;
    const nixKey = process.env.NUTRITIONIX_APP_KEY;

    if (nixId && nixKey) {
        try {
            // Step A: instant search — returns branded items with full nutrition +
            //         common food names (no nutrition data in this response).
            const instantRes = await fetch(
                `https://trackapi.nutritionix.com/v2/search/instant?query=${encodeURIComponent(q)}&branded=true&common=true`,
                { headers: { 'x-app-id': nixId, 'x-app-key': nixKey }, signal: AbortSignal.timeout(6000) }
            );
            const instant = await instantRes.json();

            // Branded items — convert per-serving → per-100g
            const nixBranded = (instant.branded || [])
                .filter(f => f.nf_calories > 0 && f.serving_weight_grams > 0)
                .slice(0, 6)
                .map(f => {
                    const sw = f.serving_weight_grams;
                    return {
                        name:    f.food_name,
                        brand:   f.brand_name || null,
                        serving: 100,
                        cal100:  Math.round((f.nf_calories           / sw) * 100),
                        p100:    parseFloat(((f.nf_protein            / sw) * 100).toFixed(1)),
                        c100:    parseFloat(((f.nf_total_carbohydrate / sw) * 100).toFixed(1)),
                        f100:    parseFloat(((f.nf_total_fat          / sw) * 100).toFixed(1)),
                    };
                })
                .filter(f => f.cal100 > 0);

            // Step B: natural/nutrients for top common foods.
            //         Each "100g <name>" entry returns exact per-100g nutrition.
            //         We batch up to 5 names in one request to save quota.
            const commonNames = (instant.common || []).slice(0, 5).map(f => f.food_name);
            let nixCommon = [];
            if (commonNames.length > 0) {
                const batchQuery = commonNames.map(n => `100g ${n}`).join(', ');
                const nutriRes = await fetch(
                    'https://trackapi.nutritionix.com/v2/natural/nutrients',
                    {
                        method:  'POST',
                        headers: { 'Content-Type': 'application/json', 'x-app-id': nixId, 'x-app-key': nixKey },
                        body:    JSON.stringify({ query: batchQuery }),
                        signal:  AbortSignal.timeout(7000),
                    }
                );
                const nutriData = await nutriRes.json();
                nixCommon = (nutriData.foods || [])
                    .map(f => ({
                        name:    f.food_name,
                        brand:   null,
                        serving: 100,
                        cal100:  Math.round(f.nf_calories           || 0),
                        p100:    parseFloat((f.nf_protein            || 0).toFixed(1)),
                        c100:    parseFloat((f.nf_total_carbohydrate || 0).toFixed(1)),
                        f100:    parseFloat((f.nf_total_fat          || 0).toFixed(1)),
                    }))
                    .filter(f => f.cal100 > 0);
            }

            // Common foods first (more accurate / generic), then branded.
            // Rerank both by name-relevance so "Egg" beats "Egg Salad Sandwich".
            const nixResults = rankByNameRelevance([...nixCommon, ...nixBranded], q);
            const combined   = [...localMatches, ...libraryMatches];
            addUnique(combined, nixResults, 10);

            // If Nutritionix gave us good coverage, return early
            if (combined.length >= 6) return res.json(combined.slice(0, 18));

            // Otherwise fall through to supplement with OFF
            const offItems = rankByNameRelevance(await searchOffProducts(12), q);
            addUnique(combined, offItems, 6);

            return res.json(combined.slice(0, 18));

        } catch (e) {
            console.error('Nutritionix error:', e.message);
            // Fall through to the Open Food Facts + USDA tier below
        }
    }

    // 4 ── Open Food Facts + USDA FoodData Central — fired in parallel.
    //      These run if Nutritionix keys are not configured or if it errored.
    //      USDA Foundation/SR Legacy = government-verified generic food data.
    //      OFF = 3 M+ branded/packaged products worldwide (no API key needed).
    const usdaKey = process.env.USDA_API_KEY || 'DEMO_KEY';

    const [offResult, usdaResult] = await Promise.allSettled([
        // ── Open Food Facts (always free, no key) ─────────────────────────────
        searchOffProducts(18),

        // ── USDA FoodData Central (Foundation + SR Legacy = gold standard) ────
        (async () => {
            const url = `https://api.nal.usda.gov/fdc/v1/foods/search?api_key=${usdaKey}&query=${encodeURIComponent(q)}&pageSize=12&dataType=Foundation,SR%20Legacy,Survey%20(FNDDS),Branded&nutrients=1008,1003,1005,1004`;
            const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
            const data = await r.json();
            return (data.foods || [])
                .filter(f => f.description?.trim())
                .map(f => {
                    const get = id => f.foodNutrients?.find(n => n.nutrientId === id)?.value || 0;
                    return {
                        name:    f.description.trim(),
                        brand:   f.brandOwner || f.brandName || null,
                        serving: 100,
                        cal100:  Math.round(get(1008)),
                        p100:    parseFloat(get(1003).toFixed(1)),
                        c100:    parseFloat(get(1005).toFixed(1)),
                        f100:    parseFloat(get(1004).toFixed(1)),
                    };
                })
                .filter(f => f.cal100 > 0);
        })(),
    ]);

    const offItems2  = rankByNameRelevance(offResult.status  === 'fulfilled' ? offResult.value  : [], q);
    const usdaItems  = rankByNameRelevance(usdaResult.status === 'fulfilled' ? usdaResult.value : [], q);

    const combined2 = [...localMatches, ...libraryMatches];
    addUnique(combined2, usdaItems,  8);
    addUnique(combined2, offItems2, 10);

    if (combined2.length) return res.json(combined2.slice(0, 18));

    if (offResult.status  === 'rejected') console.error('OFF error:',  offResult.reason?.message);
    if (usdaResult.status === 'rejected') console.error('USDA error:', usdaResult.reason?.message);

    // Final fallback — local + library only
    const fallback = [...localMatches, ...libraryMatches];
    if (fallback.length) return res.json(fallback);
    res.status(502).json({ error: 'Food search unavailable. Use manual entry.' });
});

// ==========================================================================
// --- PROTECTED: "Calcular macros" — type a food and an amount, get the macros ---
// ==========================================================================
// The client types "Medalla Light", "10", "oz". This finds the food and works out the macros for THAT
// amount, which the form then shows for the client to check and edit before anything is saved.
//
// The rule that keeps it trustworthy: **macros only ever come from a food database.** Never from a
// model. The AI (when used at all) is asked ONE thing — "how many grams is 2 huevos?" — and only when
// the amount is a counted unit that no database knows the weight of. Everything else is arithmetic.
//
//   candidates: curated local DB  ->  community library  ->  USDA  ->  Open Food Facts
//   matching:   EVERY word of the name must appear in the candidate (so "Medalla Light" never
//               matches "Papa John's"); best name match first
//   amount:     mass -> exact · volume -> millilitres ≈ grams (approximate, said so) ·
//               counted unit -> the food's own known unit weight, else the AI's gram estimate

const FOOD_LOOKUP_ENABLED = process.env.FOOD_LOOKUP_ENABLED !== 'false';
// Cheap lookups (database arithmetic) are only rate-limited; the AI weight estimate has its own
// daily cap per client and shares the global monthly cap above.
const FOOD_LOOKUP_AI_DAILY_LIMIT = intEnv(process.env.FOOD_LOOKUP_AI_DAILY_LIMIT, 30);
// Last-resort web search, for a brand no database knows and that has no sensible generic
// equivalent either. It is billed PER SEARCH on top of tokens, so it gets its own, much tighter
// daily cap and runs at most a couple of searches per lookup. Set to 'false' to switch it off.
const FOOD_LOOKUP_WEB_SEARCH     = process.env.FOOD_LOOKUP_WEB_SEARCH !== 'false';
const FOOD_LOOKUP_WEB_DAILY_LIMIT = intEnv(process.env.FOOD_LOOKUP_WEB_DAILY_LIMIT, 5);
const lookupLimiter = rateLimit({
    windowMs: 60 * 1000, max: intEnv(process.env.FOOD_LOOKUP_RATE_PER_MIN, 20), standardHeaders: true, legacyHeaders: false,
    keyGenerator: (req) => String(req.user?.id || 'anon'),   // runs after authenticateToken
    message: { message: 'Demasiadas búsquedas seguidas. Espera un momento.' },
});

const LOOKUP_STOPWORDS = new Set(['de', 'del', 'la', 'el', 'los', 'las', 'con', 'y', 'en', 'al', 'a', 'un', 'una', 'of', 'the', 'and', 'with']);
const lookupStem = (t) => (t.length > 3 && t.endsWith('s') ? t.slice(0, -1) : t);
const lookupTokens = (s) => normalizeStr(String(s || '')).split(/[^a-z0-9ñ]+/).filter(t => t && !LOOKUP_STOPWORDS.has(t)).map(lookupStem);

/** A library food as { kind:'per100', per100 } (mass amount) or { kind:'amount', base, macros }. */
const libraryBasis = (doc) => {
    const macros = { calories: doc.calories || 0, protein: doc.protein || 0, carbs: doc.carbs || 0, fat: doc.fat || 0 };
    const amt = doc.servingAmount || 0, unit = (doc.servingUnit || '').trim();
    if (amt > 0 && unit) {
        const u = FoodScale.parseUnit(unit);
        if (u && u.family === 'mass') {
            const k = 100 / (amt * u.f);
            return { kind: 'per100', per100: { cal: macros.calories * k, protein: macros.protein * k, carbs: macros.carbs * k, fat: macros.fat * k } };
        }
        return { kind: 'amount', base: { amount: amt, unit }, macros };
    }
    return { kind: 'amount', base: { amount: 1, unit: 'porción' }, macros, unknownBase: true };
};

const fetchOffCandidates = async (q) => {
    const url = `https://search.openfoodfacts.org/search?q=${encodeURIComponent(q)}&page_size=12&fields=product_name,nutriments,brands,serving_quantity`;
    const r = await fetch(url, { signal: AbortSignal.timeout(6000) });
    const data = await r.json();
    return (data.hits || []).filter(p => p.product_name?.trim()).map(p => {
        const nu = p.nutriments || {};
        const cal = Math.round(nu['energy-kcal_100g'] || nu['energy-kcal'] || (nu['energy-kj_100g'] ? nu['energy-kj_100g'] / 4.184 : 0));
        return {
            source: 'openfoodfacts', name: p.product_name.trim(),
            brand: offBrandName(p.brands),
            kind: 'per100', per100: { cal, protein: nu.proteins_100g || 0, carbs: nu.carbohydrates_100g || 0, fat: nu.fat_100g || 0 },
            unitGrams: parseFloat(p.serving_quantity) > 0 ? parseFloat(p.serving_quantity) : null,
        };
    }).filter(c => c.per100.cal > 0);
};

const fetchUsdaCandidates = async (q) => {
    const key = process.env.USDA_API_KEY || 'DEMO_KEY';
    const url = `https://api.nal.usda.gov/fdc/v1/foods/search?api_key=${key}&query=${encodeURIComponent(q)}&pageSize=10&dataType=Foundation,SR%20Legacy,Survey%20(FNDDS),Branded&nutrients=1008,1003,1005,1004`;
    const r = await fetch(url, { signal: AbortSignal.timeout(6000) });
    const data = await r.json();
    return (data.foods || []).filter(f => f.description?.trim()).map(f => {
        const get = (id) => f.foodNutrients?.find(n => n.nutrientId === id)?.value || 0;
        return {
            source: 'usda', name: f.description.trim(), brand: f.brandOwner || f.brandName || null,
            kind: 'per100', per100: { cal: get(1008), protein: get(1003), carbs: get(1005), fat: get(1004) }, unitGrams: null,
        };
    }).filter(c => c.per100.cal > 0);
};

/** Every candidate for a name, best first. Only foods whose name contains every word of the query. */
async function gatherFoodCandidates(name) {
    const need = lookupTokens(name);
    if (!need.length) return [];
    const matches = (c) => {
        const hay = lookupTokens(`${c.name} ${c.brand || ''}`);
        return need.every(t => hay.some(h => h.includes(t)));
    };
    const exact = (c) => lookupTokens(c.name).join(' ') === need.join(' ');
    const rank = (arr) => arr.filter(matches)
        .map(c => ({ c, score: exact(c) ? 3 : lookupTokens(c.name).join(' ').startsWith(need.join(' ')) ? 2 : 1 }))
        .sort((a, b) => b.score - a.score).map(x => x.c);

    // 1 ── curated local DB
    const local = rank(searchLocalFoods(name).map(f => ({
        source: 'local', name: f.name, brand: f.brand || null, kind: 'per100',
        per100: { cal: f.cal100, protein: f.p100, carbs: f.c100, fat: f.f100 },
        // 100 means "per 100 g", not "one of these weighs 100 g": only a real unit weight is trusted
        unitGrams: f.serving && f.serving !== 100 ? f.serving : null,
    })));

    // 2 ── community library
    let library = [];
    try {
        const pattern = normalizeStr(name).split(/\s+/).filter(Boolean)
            .map(t => `(?=.*${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`).join('');
        const docs = await FoodLibrary.find({ nameNorm: new RegExp(pattern, 'i') }).sort({ timesUsed: -1 }).limit(8);
        library = rank(docs.map(d => ({ source: 'library', name: d.name, brand: null, ...libraryBasis(d) })));
    } catch (_) { /* non-blocking */ }

    // 3 + 4 ── USDA and Open Food Facts, in parallel; either may fail without failing the lookup
    const [usda, off] = await Promise.allSettled([fetchUsdaCandidates(name), fetchOffCandidates(name)]);
    return [
        ...local, ...library,
        ...rank(usda.status === 'fulfilled' ? usda.value : []),
        ...rank(off.status === 'fulfilled' ? off.value : []),
    ];
}

const FOOD_WEIGHT_SCHEMA = {
    type: 'object', additionalProperties: false,
    properties: { grams: { type: 'number', description: 'Peso total estimado en gramos de la cantidad pedida' } },
    required: ['grams'],
};

/** AI: the weight, in grams, of a counted amount ("2 huevos"). It never sees or produces macros. */
async function estimateGrams(name, amount, unit) {
    const resp = await anthropic.messages.create({
        model: 'claude-haiku-4-5', max_tokens: 200,
        system: 'Estimas el PESO en gramos de una cantidad de comida. Usa la porción comestible (sin hueso ni cáscara), peso cocido si el alimento normalmente se come cocido, y un tamaño TÍPICO, no el más grande. Referencias: 1 huevo ≈ 50 g, 1 rebanada de pan ≈ 30 g, 1 plátano ≈ 120 g, 1 papa mediana ≈ 150 g, 1 taza de líquido ≈ 240 g, 1 taza de arroz o avena cocidos ≈ 150 g, 1 pechuga de pollo ≈ 150 g, 1 cucharada ≈ 15 g. Devuelve solo el peso total. No calcules calorías ni macros.',
        messages: [{ role: 'user', content: `Alimento: "${name}". Cantidad: ${amount} ${unit}. ¿Cuántos gramos pesa en total?` }],
        output_config: { format: { type: 'json_schema', schema: FOOD_WEIGHT_SCHEMA } },
    }, { timeout: 15000, maxRetries: 1 });
    const block = resp.content.find(b => b.type === 'text');
    const g = Number(JSON.parse(block?.text || '{}').grams);
    return Number.isFinite(g) && g > 0 && g < 100000 ? g : null;
}

const FOOD_GENERIC_SCHEMA = {
    type: 'object', additionalProperties: false,
    properties: {
        confident: { type: 'boolean', description: 'true solo si es un alimento o bebida reconocible y existe un equivalente genérico razonable' },
        generic_es: { type: 'string', description: 'Nombre del alimento genérico más cercano, sin marca, en español' },
        generic_en: { type: 'string', description: 'El mismo alimento genérico en inglés (como aparece en bases de datos como USDA)' },
    },
    required: ['confident', 'generic_es', 'generic_en'],
};

/** AI: the closest GENERIC food to a brand or local dish no database has ("Medalla Light" -> light beer).
 *  It only names a category; the macros still come from the database. */
async function suggestGenericFood(name) {
    const resp = await anthropic.messages.create({
        model: 'claude-haiku-4-5', max_tokens: 200,
        system: 'El usuario escribió un alimento o bebida (a menudo una marca o plato local) que no está en la base de datos de nutrición. Devuelve el alimento GENÉRICO más cercano, sin marca ni preparación especial, en español y en inglés. Ejemplos: "Medalla Light" -> cerveza light / light beer; "Malta India" -> malta / malt beverage; "Quesito" -> pastelito de queso / cheese pastry. Si no es una comida o bebida reconocible, o no hay un equivalente genérico razonable, devuelve confident=false. No calcules calorías ni macros.',
        messages: [{ role: 'user', content: `Alimento: "${name}"` }],
        output_config: { format: { type: 'json_schema', schema: FOOD_GENERIC_SCHEMA } },
    }, { timeout: 15000, maxRetries: 1 });
    const block = resp.content.find(b => b.type === 'text');
    const j = JSON.parse(block?.text || '{}');
    const es = typeof j.generic_es === 'string' ? j.generic_es.trim().slice(0, 80) : '';
    const en = typeof j.generic_en === 'string' ? j.generic_en.trim().slice(0, 80) : '';
    return j.confident === true && (es || en) ? { es, en } : null;
}

/**
 * Run one capped AI call for a client, counting it against the global monthly cap and a per-client
 * daily cap. Returns { value } or { skipped: 'off'|'cap'|'error' }.
 *
 * `scope` keeps the counters separate: the cheap token-only calls (weigh an amount, name a generic
 * food) share one allowance, and web search — billed per search on top of tokens — has its own,
 * much smaller one. A caller must never be able to spend the expensive budget on a cheap job.
 */
async function withLookupAi(userId, run, { scope = 'client_lookup', limit = FOOD_LOOKUP_AI_DAILY_LIMIT } = {}) {
    if (!FOOD_NLP_ENABLED || !anthropic) return { skipped: 'off' };
    const now = new Date(), month = now.toISOString().slice(0, 7), day = now.toISOString().slice(0, 10);
    const [globalUse, clientUse] = await Promise.all([
        AiUsage.findOne({ scope: 'global', clientId: null, period: month }),
        AiUsage.findOne({ scope, clientId: userId, period: day }),
    ]);
    if ((globalUse?.count || 0) >= MEAL_MONTHLY_LIMIT || (clientUse?.count || 0) >= limit) return { skipped: 'cap' };
    try {
        const value = await run();
        await Promise.all([
            AiUsage.updateOne({ scope: 'global', clientId: null, period: month }, { $inc: { count: 1 } }, { upsert: true }),
            AiUsage.updateOne({ scope, clientId: userId, period: day }, { $inc: { count: 1 } }, { upsert: true }),
        ]);
        return { value };
    } catch (e) {
        console.error('Food lookup AI error:', e.message);
        return { skipped: 'error' };
    }
}
const AI_SKIP_ADVICE = {
    off: 'Pon la cantidad en gramos u onzas.',
    cap: 'Llegaste al límite de estimaciones de hoy. Pon la cantidad en gramos u onzas.',
    error: 'No pude estimar el peso ahora. Pon la cantidad en gramos u onzas.',
};

const SOURCE_LABELS = { local: 'Base de datos de FitBySuárez', library: 'Alimentos de la comunidad', usda: 'USDA FoodData Central', openfoodfacts: 'Open Food Facts', web: 'Búsqueda en internet' };

// ── Last resort: read the brand's own numbers off the web ────────────────────
//
// Everything above this point obeys one rule — macros come from a food database, never from a
// model (§ 44). This step is the documented exception, for a product no database knows and that
// has no sensible generic either (a local brand like "Malta India"). The numbers come from a web
// page the model read, so they are NOT database-verified: the result is labelled as coming from
// the internet, carries the page it came from, and is always marked approximate so the client
// checks it before saving. It only ever pre-fills the form — nothing is written on its own.
//
// Cost: web search is billed per search, so max_uses is 2 and the whole step sits behind its own
// small daily cap per client plus the global monthly cap.
const FOOD_WEB_SCHEMA = {
    type: 'object', additionalProperties: false,
    properties: {
        found:        { type: 'boolean', description: 'true solo si encontraste información nutricional real de ESTE producto' },
        name:         { type: 'string',  description: 'Nombre del producto tal como aparece en la fuente; vacío si found=false' },
        basis:        { type: 'string',  enum: ['per100', 'serving', 'none'], description: 'per100 si los valores son por 100 g o 100 ml; serving si son por porción; none si no encontraste nada' },
        servingAmount:{ type: 'number',  description: 'Tamaño de la porción cuando basis=serving (0 en otro caso)' },
        servingUnit:  { type: 'string',  description: 'Unidad de esa porción: g, ml, oz, fl oz, galletas, porción… (vacío si no aplica)' },
        servingGrams: { type: 'number',  description: 'Peso en gramos (o ml) de esa porción si la fuente lo indica, ej. "4 galletas (30 g)" -> 30. 0 si no se indica.' },
        calories:     { type: 'number',  description: 'Calorías para la base indicada' },
        protein:      { type: 'number',  description: 'Proteína en gramos para la base indicada' },
        carbs:        { type: 'number',  description: 'Carbohidratos en gramos para la base indicada' },
        fat:          { type: 'number',  description: 'Grasa en gramos para la base indicada' },
        sourceUrl:    { type: 'string',  description: 'URL de la página de donde salieron los valores; vacío si found=false' },
    },
    required: ['found', 'name', 'basis', 'servingAmount', 'servingUnit', 'servingGrams', 'calories', 'protein', 'carbs', 'fat', 'sourceUrl'],
};

/** Ask the model to look the product up on the web. Returns a candidate, or null. */
async function searchWebForFood(name) {
    const resp = await anthropic.messages.create({
        model: 'claude-haiku-4-5',
        max_tokens: 1500,
        system: 'Buscas en internet la información nutricional de un producto de marca que no está en las bases de datos. Usa la página del fabricante o una fuente nutricional confiable. Copia los valores TAL COMO están publicados: no los inventes, no los estimes y no los promedies con otros productos. Si solo encuentras valores por porción, usa basis="serving" e indica el tamaño de esa porción. Si no encuentras información real de ESTE producto, devuelve found=false y basis="none" — es correcto no encontrar nada.',
        messages: [{ role: 'user', content: `Información nutricional de: "${name}". Devuelve los valores publicados y la URL de donde los sacaste.` }],
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 2 }],
        output_config: { format: { type: 'json_schema', schema: FOOD_WEB_SCHEMA } },
    }, { timeout: 40000, maxRetries: 1 });

    // A server tool that fails comes back as a normal 200 with an error block, not an exception.
    const toolErr = resp.content.find(b => b.type === 'web_search_tool_result' && !Array.isArray(b.content));
    if (toolErr) { console.warn('Food web search tool error:', toolErr.content?.error_code); return null; }

    const block = resp.content.filter(b => b.type === 'text').pop();
    let j; try { j = JSON.parse(block?.text || '{}'); } catch { return null; }
    if (j.found !== true || j.basis === 'none') return null;

    const num = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : 0; };
    const cal = num(j.calories);
    if (!(cal > 0)) return null;                       // a product with no calories is not a reading
    const macros = { calories: cal, protein: num(j.protein), carbs: num(j.carbs), fat: num(j.fat) };
    const url = typeof j.sourceUrl === 'string' && /^https?:\/\//i.test(j.sourceUrl) ? j.sourceUrl : '';
    let host = '';
    try { host = url ? new URL(url).hostname.replace(/^www\./, '') : ''; } catch { host = ''; }
    const base = { source: 'web', name: String(j.name || name).trim().slice(0, 120) || name, brand: null, sourceUrl: url, sourceHost: host };

    if (j.basis === 'per100') {
        return { ...base, kind: 'per100', per100: { cal: macros.calories, protein: macros.protein, carbs: macros.carbs, fat: macros.fat }, unitGrams: null };
    }
    const amt = num(j.servingAmount), unit = String(j.servingUnit || '').trim();
    const grams = num(j.servingGrams);
    // A serving the label also gives a weight for ("4 galletas (30 g)") becomes a per-100 g reading,
    // so the client can ask for it in grams or ounces like any other food. Without that weight the
    // numbers can only be scaled in the serving's own unit.
    if (grams > 0) {
        const k = 100 / grams;
        return { ...base, kind: 'per100', unitGrams: amt > 0 ? grams / amt : null,
                 per100: { cal: macros.calories * k, protein: macros.protein * k, carbs: macros.carbs * k, fat: macros.fat * k } };
    }
    if (!(amt > 0) || !unit) return null;
    return { ...base, kind: 'amount', base: { amount: amt, unit }, macros };
}

/**
 * Macros of candidate `c` for the requested amount, or null when it cannot be worked out.
 * `grams` is the AI's weight estimate for a counted amount (null if none was made).
 */
function macrosForCandidate(c, req, grams) {
    const ru = FoodScale.parseUnit(req.unit);
    if (!ru) return null;
    if (c.kind === 'amount') {
        const f = FoodScale.factor(c.base, req);
        if (!f.ok) return null;
        return { macros: FoodScale.scaleMacros(c.macros, f.factor), approx: !!c.unknownBase, note: c.unknownBase ? 'La comunidad no anotó la cantidad de este alimento: lo tomé como 1 porción.' : '' };
    }
    let g = null, approx = false, note = '';
    if (ru.family === 'mass') g = req.amount * ru.f;
    // Only liquid measures can be taken at water's density. A cup or spoonful of a SOLID (rice, oats,
    // flour) weighs anything from a third to a full cup of water, so those are weighed like a counted
    // amount instead (AI estimate, or refused) — 240 g of rice would be ~50% too many calories.
    else if (ru.family === 'volume' && ['ml', 'l', 'floz'].includes(ru.key)) { g = req.amount * ru.f; approx = true; note = 'Estimado: asumí que 1 ml pesa 1 g (como el agua).'; }
    else if (c.unitGrams && (ru.key === 'serving' || lookupTokens(c.name).includes(ru.key))) {
        g = req.amount * c.unitGrams; approx = true; note = `Estimado con el peso por unidad de la base de datos (${Math.round(c.unitGrams)} g).`;
    } else if (grams) { g = grams; approx = true; note = `Estimado: ${Math.round(grams)} g en total (peso aproximado calculado por IA; los macros salen de la base de datos).`; }
    if (!(g > 0)) return null;
    const k = g / 100;
    return {
        macros: FoodScale.scaleMacros({ calories: c.per100.cal, protein: c.per100.protein, carbs: c.per100.carbs, fat: c.per100.fat }, k),
        approx, note, grams: Math.round(g),
    };
}

app.post('/api/food-lookup', authenticateToken, lookupLimiter, async (req, res) => {
    if (!FOOD_LOOKUP_ENABLED) return res.status(503).json({ message: 'Calcular macros no está disponible por ahora.' });
    try {
        const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
        const unit = typeof req.body?.unit === 'string' ? req.body.unit.trim() : '';
        const amount = Number(req.body?.amount);
        if (name.length < 2 || name.length > 120) return res.status(400).json({ message: 'Escribe el nombre del alimento.' });
        if (!(amount > 0) || amount > 100000) return res.status(400).json({ message: 'Escribe una cantidad mayor que 0.' });
        if (!unit || unit.length > 30) return res.status(400).json({ message: 'Escribe la unidad (oz, g, huevos…).' });
        const request = { amount, unit };
        const ru = FoodScale.parseUnit(unit);

        let candidates = await gatherFoodCandidates(name);

        // Nothing under that name — the databases do not carry most brands. Two fallbacks, in this
        // order, because they are not equally good:
        //
        //   1. THE WEB, for the product itself. Real published numbers for the actual brand.
        //   2. A GENERIC equivalent, as an approximation.
        //
        // The generic step used to come first and it is too eager to be trusted with a brand: asked
        // for "Export Sodas Royal Border" (a cracker) it answered "refresco" — it read "Sodas" as a
        // soft drink — and returned 12 cal for 30 g of something that is about 130. A wrong food
        // labelled "aproximación" still reads as an answer. The web found the real product, so the
        // web goes first and the generic is what is left when even that finds nothing.
        //
        // Cost: the web step is billed per search, so it only runs when every database missed, at
        // most twice per lookup, behind its own small daily cap (FOOD_LOOKUP_WEB_DAILY_LIMIT).
        if (!candidates.length && FOOD_LOOKUP_WEB_SEARCH) {
            const w = await withLookupAi(req.user.id, () => searchWebForFood(name),
                { scope: 'client_lookup_web', limit: FOOD_LOOKUP_WEB_DAILY_LIMIT });
            if (w.value) candidates = [w.value];
        }

        // Still nothing: fall back to the closest generic food and say so. The AI only names a
        // category here — the numbers still come from a database.
        let genericUsed = null;
        if (!candidates.length) {
            const g = await withLookupAi(req.user.id, () => suggestGenericFood(name));
            if (g.value) {
                const found = [...await gatherFoodCandidates(g.value.es || g.value.en), ...(g.value.en && g.value.en !== g.value.es ? await gatherFoodCandidates(g.value.en) : [])];
                const seen = new Set();
                // Spanish and English results arrive in separate batches; put the most trustworthy SOURCE
                // first again (curated, community, USDA, then Open Food Facts — whose crowd-sourced
                // entries are the least reliable), keeping the name-match order inside each source.
                const priority = { local: 0, library: 1, usda: 2, openfoodfacts: 3 };
                candidates = found.filter(c => { const k = `${c.source}|${c.name}`; if (seen.has(k)) return false; seen.add(k); return true; })
                    .sort((a, b) => (priority[a.source] ?? 9) - (priority[b.source] ?? 9));
                if (candidates.length) genericUsed = g.value.es || g.value.en;
            }
        }
        if (!candidates.length) {
            return res.json({ found: false, reason: 'not_found', message: `No encontré «${name}». Escribe los macros a mano, o prueba otro nombre.` });
        }

        // A counted or kitchen-measure amount ("2 huevos", "1 taza") that nothing in the databases can
        // weigh: ask the AI for the weight ONLY (once, shared by every candidate), within its caps.
        let grams = null, aiNote = '';
        const needsWeight = ru.family !== 'mass' && !(ru.family === 'volume' && ['ml', 'l', 'floz'].includes(ru.key))
            && !candidates.some(c => c.kind === 'per100' && c.unitGrams && (ru.key === 'serving' || lookupTokens(c.name).includes(ru.key)))
            && !candidates.some(c => c.kind === 'amount' && FoodScale.factor(c.base, request).ok);
        if (needsWeight) {
            const w = await withLookupAi(req.user.id, () => estimateGrams(name, amount, unit));
            if (w.value) grams = w.value;
            else aiNote = `No sé cuánto pesa esa cantidad. ${AI_SKIP_ADVICE[w.skipped] || AI_SKIP_ADVICE.off}`;
        }

        const results = [];
        for (const c of candidates) {
            const r = macrosForCandidate(c, request, grams);
            if (!r) continue;
            const genericNote = genericUsed ? `No encontré «${name}»; usé «${genericUsed}» (genérico) como aproximación.` : '';
            const webNote = c.source === 'web'
                ? `Tomado de internet${c.sourceHost ? ` (${c.sourceHost})` : ''}, no de una base de datos verificada. Revísalo contra el empaque.`
                : '';
            results.push({
                name: c.name, brand: c.brand, source: c.source, sourceLabel: SOURCE_LABELS[c.source] || c.source,
                // A web reading says so plainly: not checked against a food database.
                macros: r.macros, approx: r.approx || !!genericUsed || c.source === 'web',
                note: [genericNote, webNote, r.note].filter(Boolean).join(' '), grams: r.grams ?? null,
                generic: !!genericUsed,
                sourceUrl: c.sourceUrl || null,
            });
            if (results.length >= 5) break;
        }
        if (!results.length) {
            // Be specific about WHY. Telling someone who typed "30 g" to "try grams" is no help:
            // the real reason is that the food we found is measured in something else.
            const top = candidates[0];
            const inOwnUnit = top?.kind === 'amount' && top.base?.unit
                ? `Sus valores están por «${FoodScale.fmtAmount(top.base.amount)} ${top.base.unit}»: pide la cantidad en esa unidad.`
                : '';
            return res.json({
                found: false, reason: 'cannot_convert',
                message: `Encontré «${top.name}», pero no puedo calcular «${amount} ${unit}». ${inOwnUnit || aiNote || 'Prueba con gramos u onzas.'}`,
            });
        }
        const [best, ...alternatives] = results;
        res.json({ found: true, amount, unit, ...best, alternatives });
    } catch (e) {
        console.error('Food lookup error:', e.message);
        res.status(500).json({ message: 'No se pudo calcular. Intenta de nuevo.' });
    }
});

// ==========================================================================
// --- PROTECTED: AI Meal Recommender ---
// LLM proposes meal ideas (ingredient + grams); the server recomputes the
// real macros from the food database so displayed numbers are trustworthy.
// ==========================================================================
const MEAL_SUGGESTION_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        suggestions: {
            type: 'array',
            items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    title:     { type: 'string', description: 'Nombre corto de la comida o snack, en español' },
                    rationale: { type: 'string', description: 'Una frase breve explicando por qué ayuda a cerrar los macros' },
                    items: {
                        type: 'array',
                        items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                food:  { type: 'string', description: 'Nombre genérico y simple del ingrediente (ej: "Pechuga de pollo", "Arroz blanco", "Aceite de oliva"), no un platillo compuesto' },
                                grams: { type: 'number', description: 'Cantidad en gramos' },
                            },
                            required: ['food', 'grams'],
                        },
                    },
                },
                required: ['title', 'rationale', 'items'],
            },
        },
    },
    required: ['suggestions'],
};

app.post('/api/meal-suggestion', authenticateToken, async (req, res) => {
    if (!MEAL_SUGGESTION_ENABLED) {
        return res.status(503).json({ message: 'El recomendador de comidas estará disponible pronto.' });
    }
    if (!anthropic) {
        return res.status(503).json({ message: 'El recomendador de comidas no está configurado. Agrega ANTHROPIC_API_KEY en .env.' });
    }
    try {
        // Resolve whose preferences to use: a trainer may request for a client; a
        // client only for themselves. Preferences are always read from the DB,
        // never trusted from the request body.
        let targetId = req.user.id;
        if (req.body.clientId && (req.user.role === 'trainer' || req.user.role === 'admin')) {
            targetId = req.body.clientId;
        } else if (req.body.clientId && String(req.body.clientId) !== String(req.user.id)) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const user = await User.findById(targetId).select('dietaryPreferences macroSettings');
        if (!user) return res.status(404).json({ message: 'Usuario no encontrado' });

        // ── Usage caps (cost protection) ───────────────────────────────────
        // Per-client daily limit + hard global monthly cap. Checked before the
        // paid API call; incremented only on success.
        const usageNow = new Date();
        const usageMonth = usageNow.toISOString().slice(0, 7);   // YYYY-MM
        const usageDay   = usageNow.toISOString().slice(0, 10);  // YYYY-MM-DD
        const [globalUse, clientUse] = await Promise.all([
            AiUsage.findOne({ scope: 'global', clientId: null,     period: usageMonth }),
            AiUsage.findOne({ scope: 'client', clientId: targetId, period: usageDay   }),
        ]);
        if ((globalUse?.count || 0) >= MEAL_MONTHLY_LIMIT) {
            return res.status(429).json({ message: 'El recomendador alcanzó su límite de uso este mes. Estará disponible de nuevo el próximo mes.' });
        }
        if ((clientUse?.count || 0) >= MEAL_DAILY_LIMIT) {
            return res.status(429).json({ message: `Alcanzaste el máximo de ${MEAL_DAILY_LIMIT} sugerencias por hoy. Vuelve mañana 💪` });
        }

        // Remaining macros for the day come from the client (it knows unsaved
        // foods on screen). Clamp to non-negative integers.
        const r = req.body.remaining || {};
        const remaining = {
            calories: Math.max(0, Math.round(Number(r.calories) || 0)),
            protein:  Math.max(0, Math.round(Number(r.protein)  || 0)),
            carbs:    Math.max(0, Math.round(Number(r.carbs)    || 0)),
            fat:      Math.max(0, Math.round(Number(r.fat)      || 0)),
        };
        if (remaining.calories <= 0 && remaining.protein <= 0 && remaining.carbs <= 0 && remaining.fat <= 0) {
            return res.status(400).json({ message: 'Ya alcanzaste tus macros — no hay nada que recomendar.' });
        }

        // Foods already eaten today (names only) so suggestions add variety.
        const eaten = Array.isArray(req.body.eaten)
            ? req.body.eaten.filter(x => typeof x === 'string').slice(0, 40)
            : [];

        const prefs = user.dietaryPreferences || {};
        const allergies = (prefs.allergies || []).join(', ') || 'ninguna';
        const dislikes  = (prefs.dislikes  || []).join(', ') || 'ninguno';
        const dietType  = prefs.dietType || 'sin preferencia (omnívoro)';
        const notes     = (prefs.notes || '').trim() || 'ninguna';

        const systemPrompt =
`Eres un asistente de nutrición para una app de coaching fitness. El cliente ya comió saludable hoy pero le faltan macros para llegar a su meta. Sugiere comidas o snacks COMPLETOS y realistas que ayuden a cerrar la diferencia.

REGLAS ESTRICTAS:
- NUNCA incluyas estos alérgenos ni nada derivado de ellos: ${allergies}.
- Respeta el tipo de dieta: ${dietType}.
- Evita estos alimentos que no le gustan (a menos que sea imprescindible): ${dislikes}.
- Considera estas notas del cliente: ${notes}.
- Da exactamente 3 sugerencias distintas.
- Cada sugerencia debe priorizar cerrar el macro que más falta (normalmente proteína).
- Usa el nombre MÁS SIMPLE y genérico del ingrediente, sin palabras de preparación, empaque ni adjetivos. Ejemplos:
    · "Yogur griego" (NO "Yogur griego natural")
    · "Atún" (NO "Atún enlatado en agua")
    · "Papa" (NO "Papa cocida")
    · "Pechuga de pollo" (NO "Pechuga de pollo a la plancha")
  Nada de platillos compuestos ni marcas comerciales — solo el alimento base como aparecería en una base de datos nutricional.
- Especifica gramos realistas por ingrediente.
- No calcules tú las calorías ni macros; solo propón ingredientes y gramos. El sistema calculará los macros reales.
- Responde en español.`;

        const userPrompt =
`Macros que faltan para hoy:
- Calorías: ${remaining.calories} kcal
- Proteína: ${remaining.protein} g
- Carbohidratos: ${remaining.carbs} g
- Grasas: ${remaining.fat} g

Ya comió hoy: ${eaten.length ? eaten.join(', ') : '(sin registro detallado)'}

Sugiere 3 comidas/snacks para acercarlo a su meta.`;

        // Fail fast if Anthropic is slow — don't leave the client spinning.
        const aiResp = await anthropic.messages.create({
            model: 'claude-haiku-4-5',
            max_tokens: 2000,
            system: systemPrompt,
            messages: [{ role: 'user', content: userPrompt }],
            output_config: { format: { type: 'json_schema', schema: MEAL_SUGGESTION_SCHEMA } },
        }, { timeout: 25000, maxRetries: 1 });

        const textBlock = aiResp.content.find(b => b.type === 'text');
        let parsed;
        try { parsed = JSON.parse(textBlock?.text || '{}'); }
        catch { return res.status(502).json({ message: 'No se pudo interpretar la sugerencia. Intenta de nuevo.' }); }

        const rawSuggestions = Array.isArray(parsed.suggestions) ? parsed.suggestions.slice(0, 3) : [];

        // Verify every ingredient against the food DB, in parallel, and recompute
        // the real macros. The LLM's numbers are never used.
        const verified = await Promise.all(rawSuggestions.map(async (s) => {
            const items = Array.isArray(s.items) ? s.items.slice(0, 8) : [];
            const resolved = await Promise.all(items.map(async (it) => {
                const grams = Math.max(0, Number(it.grams) || 0);
                const macro = await resolveIngredientMacros(it.food);
                if (!macro || grams <= 0) {
                    return { food: it.food, grams, verified: false, calories: 0, protein: 0, carbs: 0, fat: 0 };
                }
                const factor = grams / 100;
                return {
                    food: it.food,
                    matchedName: macro.name,
                    grams,
                    verified: true,
                    calories: Math.round(macro.per100.cal     * factor),
                    protein:  Math.round(macro.per100.protein * factor),
                    carbs:    Math.round(macro.per100.carbs   * factor),
                    fat:      Math.round(macro.per100.fat     * factor),
                };
            }));
            const totals = resolved.reduce((acc, it) => ({
                calories: acc.calories + it.calories,
                protein:  acc.protein  + it.protein,
                carbs:    acc.carbs    + it.carbs,
                fat:      acc.fat      + it.fat,
            }), { calories: 0, protein: 0, carbs: 0, fat: 0 });
            return {
                title: String(s.title || 'Sugerencia'),
                rationale: String(s.rationale || ''),
                items: resolved,
                totals,
                hasUnverified: resolved.some(it => !it.verified),
            };
        }));

        // Count this successful call against the daily + monthly caps.
        await Promise.all([
            AiUsage.updateOne({ scope: 'global', clientId: null,     period: usageMonth }, { $inc: { count: 1 } }, { upsert: true }),
            AiUsage.updateOne({ scope: 'client', clientId: targetId, period: usageDay   }, { $inc: { count: 1 } }, { upsert: true }),
        ]);

        res.json({ remaining, suggestions: verified });
    } catch (e) {
        console.error('Meal suggestion error:', e.message);
        const isTimeout = e?.name === 'APIConnectionTimeoutError' || /timeout|timed out/i.test(e?.message || '');
        const msg = e.status === 401
            ? 'Error de autenticación con el servicio de IA. Contacta al administrador.'
            : isTimeout
            ? 'El recomendador tardó demasiado. Intenta de nuevo.'
            : 'Error generando sugerencias. Intenta de nuevo.';
        res.status(isTimeout ? 504 : 500).json({ message: msg });
    }
});

// ==========================================================================
// --- PROTECTED: Natural-language food parsing ("Describir" tab) ---
// Client types a meal in plain Spanish; Claude splits it into base foods +
// estimated grams; the server verifies macros against the food DB. The client
// confirms the preview before anything is logged.
// ==========================================================================
const FOOD_PARSE_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        items: {
            type: 'array',
            items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    food:  { type: 'string', description: 'Nombre base más simple y genérico del alimento, sin preparación ni marca (ej: "Huevo", "Avena", "Arroz blanco", "Plátano", "Leche", "Café")' },
                    grams: { type: 'number', description: 'Cantidad total estimada en gramos' },
                },
                required: ['food', 'grams'],
            },
        },
    },
    required: ['items'],
};

app.post('/api/parse-food', authenticateToken, async (req, res) => {
    if (!FOOD_NLP_ENABLED) {
        return res.status(503).json({ message: 'El registro por texto estará disponible pronto.' });
    }
    if (!anthropic) {
        return res.status(503).json({ message: 'La función no está configurada. Agrega ANTHROPIC_API_KEY en .env.' });
    }
    try {
        const text = (req.body.text || '').trim();
        if (text.length < 2)   return res.status(400).json({ message: 'Escribe lo que comiste.' });
        if (text.length > 500) return res.status(400).json({ message: 'El texto es demasiado largo.' });

        const targetId = req.user.id;  // clients log their own meals

        // Usage caps — shared global monthly $ cap + per-client daily NLP cap.
        const usageNow = new Date();
        const usageMonth = usageNow.toISOString().slice(0, 7);
        const usageDay   = usageNow.toISOString().slice(0, 10);
        const [globalUse, clientUse] = await Promise.all([
            AiUsage.findOne({ scope: 'global',     clientId: null,     period: usageMonth }),
            AiUsage.findOne({ scope: 'client_nlp', clientId: targetId, period: usageDay   }),
        ]);
        if ((globalUse?.count || 0) >= MEAL_MONTHLY_LIMIT) {
            return res.status(429).json({ message: 'El registro por texto alcanzó su límite de uso este mes.' });
        }
        if ((clientUse?.count || 0) >= FOOD_NLP_DAILY_LIMIT) {
            return res.status(429).json({ message: `Alcanzaste el máximo de ${FOOD_NLP_DAILY_LIMIT} análisis por hoy. Vuelve mañana.` });
        }

        const systemPrompt =
`Conviertes descripciones de comidas en español en una lista estructurada de alimentos.
REGLAS:
- Devuelve cada alimento por separado con su cantidad total estimada en GRAMOS.
- Usa el nombre MÁS SIMPLE y genérico del alimento base, sin preparación, empaque ni marca (ej: "Huevo", "Avena", "Arroz blanco", "Pechuga de pollo", "Plátano", "Leche", "Café").
- Si el usuario nombra un PLATO PREPARADO conocido (ej: mofongo, tostones, alcapurrias, pastelón, canoas, arroz con gandules, pernil, sancocho, mallorca, tripleta), trátalo como UN SOLO alimento con ese nombre. NO lo descompongas en ingredientes (aceite, sal, ajo, etc.).
- Solo separa cuando el usuario menciona alimentos distintos juntos (ej: "arroz y habichuelas" → "Arroz" y "Habichuelas"; "café con leche" → "Café" y "Leche"; "avena con plátano" → "Avena" y "Plátano").
- No agregues ingredientes, condimentos, aceite ni sal que el usuario no haya mencionado.
- Estima gramos usando PESO COCIDO y PORCIÓN COMESTIBLE (sin hueso ni cáscara), con porciones TÍPICAS, no máximas. Guía de referencia:
    · 1 huevo ≈ 50g  ·  1 rebanada de pan ≈ 30g  ·  1 plátano ≈ 120g  ·  1 papa mediana ≈ 150g
    · 1 cucharada ≈ 15g  ·  1 cucharada grande / de servir ≈ 30g
    · 1 taza de líquido ≈ 240g  ·  1 taza de arroz o avena COCIDOS ≈ 150g
    · 1 muslo de pollo (carne sin hueso) ≈ 120g  ·  1 pechuga de pollo ≈ 150g  ·  1 porción de carne o pescado ≈ 150g
- Si la unidad es ambigua, elige una porción típica conservadora (no la más grande).
- Si no se menciona cantidad, asume 1 porción típica.
- No inventes alimentos que no se mencionan, y no calcules calorías ni macros.`;
        const userPrompt = `Comida descrita: "${text}"\n\nConviértela en una lista de alimentos con gramos.`;

        const aiResp = await anthropic.messages.create({
            model: 'claude-haiku-4-5',
            max_tokens: 1500,
            system: systemPrompt,
            messages: [{ role: 'user', content: userPrompt }],
            output_config: { format: { type: 'json_schema', schema: FOOD_PARSE_SCHEMA } },
        }, { timeout: 25000, maxRetries: 1 });

        const textBlock = aiResp.content.find(b => b.type === 'text');
        let parsed;
        try { parsed = JSON.parse(textBlock?.text || '{}'); }
        catch { return res.status(502).json({ message: 'No se pudo interpretar la comida. Intenta de nuevo.' }); }

        const rawItems = Array.isArray(parsed.items) ? parsed.items.slice(0, 15) : [];

        // Verify each parsed food against the DB and compute real macros (in parallel).
        const items = await Promise.all(rawItems.map(async (it) => {
            const grams = Math.max(0, Number(it.grams) || 0);
            const macro = await resolveIngredientMacros(it.food);
            if (!macro || grams <= 0) {
                return { food: it.food, grams, verified: false, calories: 0, protein: 0, carbs: 0, fat: 0 };
            }
            const factor = grams / 100;
            return {
                food: it.food,
                matchedName: macro.name,
                grams,
                verified: true,
                calories: Math.round(macro.per100.cal     * factor),
                protein:  Math.round(macro.per100.protein * factor),
                carbs:    Math.round(macro.per100.carbs   * factor),
                fat:      Math.round(macro.per100.fat     * factor),
            };
        }));

        await Promise.all([
            AiUsage.updateOne({ scope: 'global',     clientId: null,     period: usageMonth }, { $inc: { count: 1 } }, { upsert: true }),
            AiUsage.updateOne({ scope: 'client_nlp', clientId: targetId, period: usageDay   }, { $inc: { count: 1 } }, { upsert: true }),
        ]);

        res.json({ items });
    } catch (e) {
        console.error('Food parse error:', e.message);
        const isTimeout = e?.name === 'APIConnectionTimeoutError' || /timeout|timed out/i.test(e?.message || '');
        res.status(isTimeout ? 504 : 500).json({
            message: isTimeout ? 'El análisis tardó demasiado. Intenta de nuevo.' : 'Error analizando la comida. Intenta de nuevo.',
        });
    }
});

// ==========================================================================
// --- PROTECTED: Nutrition Label Scanner (client's "Escanear > Etiqueta") ---
// Client photographs a Nutrition Facts panel; Claude vision extracts the
// serving size and macros AS PRINTED. The client confirms or edits the values
// before anything is logged — the AI result is a pre-fill, never a silent write.
// ==========================================================================
const LABEL_SCAN_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        found:        { type: 'boolean', description: 'true solo si la imagen contiene una tabla de información nutricional legible (Nutrition Facts / Datos de Nutrición)' },
        name:         { type: 'string',  description: 'Nombre del producto si es visible en la foto; si no, un nombre corto descriptivo del alimento; vacío si found=false' },
        servingText:  { type: 'string',  description: 'Tamaño de porción tal como aparece impreso, ej: "2/3 cup (55g)"; vacío si no visible' },
        servingGrams: { type: 'number',  description: 'Equivalente en gramos (o ml) del tamaño de porción impreso; 0 si el peso no aparece' },
        calories:     { type: 'number',  description: 'Calorías POR PORCIÓN tal como están impresas' },
        protein:      { type: 'number',  description: 'Proteína en gramos POR PORCIÓN' },
        carbs:        { type: 'number',  description: 'Carbohidratos totales (Total Carbohydrate) en gramos POR PORCIÓN' },
        fat:          { type: 'number',  description: 'Grasa total (Total Fat) en gramos POR PORCIÓN. Si "Total Fat" no es legible pero hay subtipos (saturada, trans, poliinsaturada, monoinsaturada), devuelve la SUMA de los subtipos visibles' },
    },
    required: ['found', 'name', 'servingText', 'servingGrams', 'calories', 'protein', 'carbs', 'fat'],
};

const SCAN_MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

app.post('/api/scan-label', authenticateToken, async (req, res) => {
    if (!FOOD_SCAN_ENABLED) {
        return res.status(503).json({ message: 'El escáner de etiquetas estará disponible pronto.' });
    }
    if (!anthropic) {
        return res.status(503).json({ message: 'La función no está configurada. Agrega ANTHROPIC_API_KEY en .env.' });
    }
    try {
        // Accept either a raw base64 string or a data URL; normalize to raw base64.
        let image = (req.body.image || '');
        let mediaType = (req.body.mediaType || 'image/jpeg');
        const dataUrlMatch = /^data:(image\/[a-z+]+);base64,(.+)$/i.exec(image);
        if (dataUrlMatch) { mediaType = dataUrlMatch[1].toLowerCase(); image = dataUrlMatch[2]; }
        if (!SCAN_MEDIA_TYPES.includes(mediaType)) {
            return res.status(400).json({ message: 'Formato de imagen no soportado. Usa JPG, PNG o WebP.' });
        }
        // Base64 sanity: non-empty and under the 2MB JSON body limit's practical ceiling.
        if (typeof image !== 'string' || image.length < 100) {
            return res.status(400).json({ message: 'No se recibió la imagen.' });
        }
        if (image.length > 1.9 * 1024 * 1024) {
            return res.status(413).json({ message: 'La imagen es demasiado grande. Toma la foto de nuevo.' });
        }

        const targetId = req.user.id;

        // Usage caps — shared global monthly $ cap + per-client daily scan cap.
        const usageNow   = new Date();
        const usageMonth = usageNow.toISOString().slice(0, 7);
        const usageDay   = usageNow.toISOString().slice(0, 10);
        const [globalUse, clientUse] = await Promise.all([
            AiUsage.findOne({ scope: 'global',      clientId: null,     period: usageMonth }),
            AiUsage.findOne({ scope: 'client_scan', clientId: targetId, period: usageDay   }),
        ]);
        if ((globalUse?.count || 0) >= MEAL_MONTHLY_LIMIT) {
            return res.status(429).json({ message: 'El escáner de etiquetas alcanzó su límite de uso este mes.' });
        }
        if ((clientUse?.count || 0) >= FOOD_SCAN_DAILY_LIMIT) {
            return res.status(429).json({ message: `Alcanzaste el máximo de ${FOOD_SCAN_DAILY_LIMIT} escaneos por hoy. Vuelve mañana.` });
        }

        const systemPrompt =
`Lees fotos de tablas de información nutricional (Nutrition Facts de EE.UU./Puerto Rico o Datos de Nutrición en español) y extraes los valores impresos.
REGLAS:
- Devuelve los valores POR PORCIÓN exactamente como están impresos. NO los conviertas a 100g ni los escales.
- Grasa: usa "Total Fat" / "Grasa Total". Si ese renglón NO aparece o no es legible, devuelve la SUMA de TODOS los subtipos de grasa visibles, INCLUYENDO la grasa trans (saturada + trans + poliinsaturada + monoinsaturada). Ejemplo: saturada 2g + trans 0.5g + poliinsaturada 1.5g + monoinsaturada 4g = 8.
- Carbohidratos: usa "Total Carbohydrate" / "Carbohidrato Total" (no restes fibra ni azúcares).
- servingGrams: el peso en gramos (o ml para líquidos) del tamaño de porción, ej: de "2/3 cup (55g)" devuelve 55. Si el peso no aparece impreso, devuelve 0 — NO lo estimes.
- Si un valor no es legible, devuelve 0 para ese valor. No inventes números.
- Si la imagen NO contiene una tabla nutricional legible, devuelve found=false con todos los valores en 0.`;

        const aiResp = await anthropic.messages.create({
            model: 'claude-haiku-4-5',
            max_tokens: 500,
            system: systemPrompt,
            messages: [{
                role: 'user',
                content: [
                    { type: 'image', source: { type: 'base64', media_type: mediaType, data: image } },
                    { type: 'text', text: 'Extrae los datos de esta etiqueta nutricional.' },
                ],
            }],
            output_config: { format: { type: 'json_schema', schema: LABEL_SCAN_SCHEMA } },
        }, { timeout: 30000, maxRetries: 1 });

        const textBlock = aiResp.content.find(b => b.type === 'text');
        let parsed;
        try { parsed = JSON.parse(textBlock?.text || '{}'); }
        catch { return res.status(502).json({ message: 'No se pudo leer la etiqueta. Intenta con una foto más clara.' }); }

        // Count usage even for found=false — the vision call was made either way.
        await Promise.all([
            AiUsage.updateOne({ scope: 'global',      clientId: null,     period: usageMonth }, { $inc: { count: 1 } }, { upsert: true }),
            AiUsage.updateOne({ scope: 'client_scan', clientId: targetId, period: usageDay   }, { $inc: { count: 1 } }, { upsert: true }),
        ]);

        if (!parsed.found) {
            return res.json({ found: false });
        }
        // Sanitize numbers: no negatives, one decimal max.
        const num = v => Math.max(0, Math.round((Number(v) || 0) * 10) / 10);
        res.json({
            found:        true,
            name:         String(parsed.name || '').slice(0, 120).trim() || 'Producto escaneado',
            servingText:  String(parsed.servingText || '').slice(0, 60).trim(),
            servingGrams: num(parsed.servingGrams),
            calories:     num(parsed.calories),
            protein:      num(parsed.protein),
            carbs:        num(parsed.carbs),
            fat:          num(parsed.fat),
        });
    } catch (e) {
        console.error('Label scan error:', e.message);
        const isTimeout = e?.name === 'APIConnectionTimeoutError' || /timeout|timed out/i.test(e?.message || '');
        res.status(isTimeout ? 504 : 500).json({
            message: isTimeout ? 'El escaneo tardó demasiado. Intenta de nuevo.' : 'Error leyendo la etiqueta. Intenta de nuevo.',
        });
    }
});

// ==========================================================================
// --- PROTECTED: AI Equipment Check (trainer's "Revisar equipo") ---
// Given a client's equipment inventory and the day's exercises + free-text
// instructions, the AI flags exercises the client lacks equipment for, or whose
// prescribed weight exceeds what they own. Advisory only; trainer-initiated.
// ==========================================================================
const EQUIPMENT_CHECK_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        results: {
            type: 'array',
            items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    name:  { type: 'string', description: 'Nombre del ejercicio, igual al recibido' },
                    ok:    { type: 'boolean', description: 'true si el cliente puede realizarlo con su equipo y pesos' },
                    issue: { type: 'string', description: 'Si ok=false, explicación breve en español (equipo faltante o peso que excede lo disponible). Vacío si ok=true.' },
                },
                required: ['name', 'ok', 'issue'],
            },
        },
    },
    required: ['results'],
};

// Render a client's equipment object into readable text for the prompt.
function describeEquipment(eq) {
    if (!eq) return '';
    const unit = eq.unit || 'lbs';
    const lines = [];
    const list = (label, arr) => { if (arr && arr.length) lines.push(`${label}: ${arr.join(', ')} ${unit}`); };
    list('Mancuernas', eq.dumbbells);
    list('Discos/Platos para barra', eq.plates);
    list('Kettlebells', eq.kettlebells);
    list('Pesos en poleas/cables', eq.cables);
    const STATION = { barra: 'Barra', banco: 'Banco plano', prensa: 'Prensa de pierna', squat: 'Rack de sentadilla' };
    const OTHER = { bands: 'Bandas', trx: 'TRX', mat: 'Colchoneta', pullup: 'Barra de dominadas', treadmill: 'Trotadora', bike: 'Bicicleta', row: 'Máquina de remo', box: 'Cajón pliométrico' };
    const stations = Object.entries(eq.stations || {}).filter(([, v]) => v).map(([k]) => STATION[k] || k);
    const other = Object.entries(eq.other || {}).filter(([, v]) => v).map(([k]) => OTHER[k] || k);
    if (stations.length) lines.push(`Estaciones: ${stations.join(', ')}`);
    if (other.length) lines.push(`Otro equipo: ${other.join(', ')}`);
    return lines.join('\n');
}

app.post('/api/equipment-check', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    if (!EQUIPMENT_CHECK_ENABLED) {
        return res.status(503).json({ message: 'La revisión de equipo estará disponible pronto.' });
    }
    if (!anthropic) {
        return res.status(503).json({ message: 'La función no está configurada. Agrega ANTHROPIC_API_KEY en .env.' });
    }
    try {
        const { clientId } = req.body;
        const exercises = Array.isArray(req.body.exercises) ? req.body.exercises.slice(0, 30) : [];
        if (!clientId) return res.status(400).json({ message: 'Falta el cliente.' });
        if (!exercises.length) return res.status(400).json({ message: 'No hay ejercicios para revisar.' });

        const client = await User.findById(clientId).select('equipment name equipmentCheckOn');
        if (!client) return res.status(404).json({ message: 'Cliente no encontrado' });

        // Per-client toggle: trainer disabled the check for this client (e.g. full-gym member).
        if (client.equipmentCheckOn === false) {
            return res.json({ results: [], disabled: true });
        }

        const equipText = describeEquipment(client.equipment);
        if (!equipText) {
            // No inventory on file — nothing to check against; tell the trainer instead of guessing.
            return res.json({ results: [], noEquipment: true });
        }

        // Usage caps — per-trainer daily + shared global monthly $ cap.
        const usageNow = new Date();
        const usageMonth = usageNow.toISOString().slice(0, 7);
        const usageDay   = usageNow.toISOString().slice(0, 10);
        const [globalUse, trainerUse] = await Promise.all([
            AiUsage.findOne({ scope: 'global',          clientId: null,        period: usageMonth }),
            AiUsage.findOne({ scope: 'equipment_check', clientId: req.user.id, period: usageDay   }),
        ]);
        if ((globalUse?.count || 0) >= MEAL_MONTHLY_LIMIT) {
            return res.status(429).json({ message: 'Se alcanzó el límite de uso de IA este mes.' });
        }
        if ((trainerUse?.count || 0) >= EQUIPMENT_CHECK_DAILY_LIMIT) {
            return res.status(429).json({ message: 'Alcanzaste el máximo de revisiones por hoy.' });
        }

        const exerciseList = exercises.map((e, i) =>
            `${i + 1}. ${String(e.name || '').trim()}${e.instructions ? ` — instrucciones: ${String(e.instructions).trim()}` : ''}`
        ).join('\n');

        const systemPrompt =
`Revisas si un cliente puede realizar los ejercicios asignados con el equipo y los pesos que tiene disponibles.
Para cada ejercicio decide ok=true o ok=false:
- ok=false si el ejercicio REQUIERE equipo que el cliente NO tiene (ej: pide cable/polea y no tiene; pide barra y no tiene; pide kettlebell y no tiene).
- ok=false si las instrucciones piden un PESO mayor al máximo que el cliente tiene disponible para ese tipo de equipo (ej: "mancuernas 40 kg" pero su mancuerna más pesada es 30 kg).
- Los ejercicios de peso corporal siempre son ok=true.
- Si NO estás seguro de que falte algo, marca ok=true (evita falsas alarmas).
Cuando ok=false, escribe en 'issue' una explicación breve en español (qué falta o qué peso excede). Cuando ok=true, 'issue' vacío.
Devuelve un resultado por cada ejercicio, con el mismo nombre recibido.`;
        const userPrompt =
`Equipo disponible del cliente:
${equipText}

Ejercicios asignados:
${exerciseList}`;

        const aiResp = await anthropic.messages.create({
            model: 'claude-haiku-4-5',
            max_tokens: 1500,
            system: systemPrompt,
            messages: [{ role: 'user', content: userPrompt }],
            output_config: { format: { type: 'json_schema', schema: EQUIPMENT_CHECK_SCHEMA } },
        }, { timeout: 25000, maxRetries: 1 });

        const textBlock = aiResp.content.find(b => b.type === 'text');
        let parsed;
        try { parsed = JSON.parse(textBlock?.text || '{}'); }
        catch { return res.status(502).json({ message: 'No se pudo interpretar la revisión. Intenta de nuevo.' }); }

        const results = (Array.isArray(parsed.results) ? parsed.results : []).map(r => ({
            name: String(r.name || ''),
            ok: r.ok !== false,
            issue: r.ok === false ? String(r.issue || 'Equipo o peso no disponible.') : '',
        }));

        await Promise.all([
            AiUsage.updateOne({ scope: 'global',          clientId: null,        period: usageMonth }, { $inc: { count: 1 } }, { upsert: true }),
            AiUsage.updateOne({ scope: 'equipment_check', clientId: req.user.id, period: usageDay   }, { $inc: { count: 1 } }, { upsert: true }),
        ]);

        res.json({ results });
    } catch (e) {
        console.error('Equipment check error:', e.message);
        const isTimeout = e?.name === 'APIConnectionTimeoutError' || /timeout|timed out/i.test(e?.message || '');
        res.status(isTimeout ? 504 : 500).json({
            message: isTimeout ? 'La revisión tardó demasiado. Intenta de nuevo.' : 'Error revisando el equipo. Intenta de nuevo.',
        });
    }
});

// ==========================================================================
// --- PROGRAM → CLIENT CALENDAR SYNC ---
// ==========================================================================
// When a trainer edits a program, every client who has it assigned gets their
// FUTURE calendar days re-synced from the new program content. Past days,
// completed/missed days, client-logged days, and trainer-customized days are
// always preserved. Manually-added standalone days (no sourceProgramId) are
// never touched. See the design decisions captured in STUDY_GUIDE / README.

// Add `n` days to a 'YYYY-MM-DD' string and return the resulting 'YYYY-MM-DD'.
const addDaysStr = (dateStr, n) => {
    const d = new Date(dateStr + 'T00:00:00');
    d.setDate(d.getDate() + n);
    const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
};

// Does a program day-cell have real content worth pushing?
const dayHasContent = (dd) =>
    !!dd && (((dd.isRest || dd.isActiveRest) && !(dd.exercises?.length)) || (dd.exercises?.length > 0));

// A client's day is "protected" (sync must not overwrite or delete it) when the
// client has engaged with it or the trainer customized it.
const isProtectedWorkout = (w) =>
    w.isComplete || w.isMissed || w.manualEdit || w.rpe != null ||
    (Array.isArray(w.exercises) && w.exercises.some(e => (e.results || '').trim() || e.isComplete));

// The alternative slot's equivalent of isProtectedWorkout(). It cannot reuse that
// one: `isComplete`/`isMissed`/`rpe` are DAY-level, so they only mean "this
// client engaged with the second routine" when the second routine is the one
// they chose. Reading them unconditionally would freeze the alternative the
// moment the client completed the PRIMARY routine.
const isAltProtected = (w) => {
    const alt = w.alternative;
    if (!alt) return false;
    if (alt.manualEdit) return true;
    if ((alt.exercises || []).some(e => (e.results || '').trim() || e.isComplete)) return true;
    if (w.chosenBlock === 'alternative' && (w.isComplete || w.isMissed || w.rpe != null)) return true;
    return false;
};

// Write a program day into the alternative slot. The slot stores a label, the
// exercises and provenance — warm-up and cooldown belong to the day, not to one
// of its routines, so they are deliberately not copied here.
const applyAltFields = (w, fields, programId, wIdx, dayNum) => {
    w.alternative = {
        label:           fields.title || '',
        exercises:       fields.exercises || [],
        sourceProgramId: programId,
        sourceWeek:      wIdx,
        sourceDayNum:    dayNum,
        manualEdit:      false,
    };
};

// Map a program day-cell to a ClientWorkout field object (mirrors the client-side
// pushProgramToCalendar mapping so assigned and synced days are identical).
const programDayToWorkout = (dd, programId, wIdx, dayNum) => {
    const base = { sourceProgramId: programId, sourceWeek: wIdx, sourceDayNum: dayNum, manualEdit: false, updatedAt: Date.now() };
    if ((dd.isRest || dd.isActiveRest) && !(dd.exercises?.length)) {
        return {
            ...base,
            title: dd.name || (dd.isActiveRest ? 'Descanso Activo' : 'Descanso'),
            isRest: true, restType: dd.isActiveRest ? 'active_rest' : 'rest',
            exercises: [], warmup: '', warmupItems: [], cooldown: '', cooldownItems: [],
        };
    }
    return {
        ...base,
        title: dd.name || `Semana ${wIdx + 1} — Día ${dayNum}`,
        isRest: false, restType: '',
        warmup:        dd.warmup        || '',
        warmupVideoUrl: dd.warmupVideo  || '',
        warmupItems:   (dd.warmupItems  || []).map(i => ({ id: i.id, name: i.name || '', videoUrl: i.videoUrl || '' })),
        cooldown:      dd.cooldown      || '',
        cooldownVideoUrl: dd.cooldownVideo || '',
        cooldownItems: (dd.cooldownItems || []).map(i => ({ id: i.id, name: i.name || '', videoUrl: i.videoUrl || '' })),
        exercises: dd.exercises.map((ex, idx) => ({
            id:           Date.now() + idx,
            name:         ex.name,
            instructions: ex.stats || ex.instructions || '',
            videoUrl:     ex.video || ex.videoUrl || '',
            isSuperset:   ex.isSuperset   || false,
            supersetHead: ex.supersetHead || false,
        })),
    };
};

// `week.days` is a Mongoose Map (schema: `days: { type: Map, of: Mixed }`), so
// bracket access (week.days["1"]) silently returns undefined — a real Map only
// exposes its entries through .get(). Reading it with brackets made every day
// look empty, which made syncProgramToClients (below) believe every day had
// been dropped from the program and delete them all from every assigned
// client's calendar on every save. Support both Map and plain-object shapes
// since the same helper doubles for pre-save plain payloads.
const getProgramDay = (week, dayNum) => {
    const days = week?.days;
    if (!days) return undefined;
    if (typeof days.get === 'function') return days.get(String(dayNum)) ?? days.get(dayNum);
    return days[String(dayNum)] ?? days[dayNum];
};

// Re-sync one program to every client that has it assigned. `todayStr` is the
// trainer's local date (passed from the browser) used as the "future" cutoff.
const syncProgramToClients = async (program, todayStr) => {
    const summary = { clients: 0, updated: 0, created: 0, removed: 0 };
    const clients = await User.find({
        $or: [
            { 'assignedProgram.programId':    program._id },
            { 'assignedProgramAlt.programId': program._id },
        ],
    });
    for (const client of clients) {
        // Which of the client's two programs is this? That decides both the dates
        // to lay it out on and the slot its days belong in — a program assigned as
        // the second routine must stay the second routine when it gains a day,
        // rather than quietly displacing the client's primary program.
        const viaAlt = String(client.assignedProgramAlt?.programId || '') === String(program._id);
        const link = viaAlt ? client.assignedProgramAlt : client.assignedProgram;
        const startDate    = link?.startDate;
        const anchorOffset = link?.anchorOffset || 0;
        if (!startDate) continue;
        summary.clients++;

        // Build the program's current slots keyed by "week-day" with target dates.
        const slots = new Map();
        for (let wIdx = 0; wIdx < (program.weeks?.length || 0); wIdx++) {
            const week = program.weeks[wIdx];
            for (let dayNum = 1; dayNum <= 7; dayNum++) {
                const dd = getProgramDay(week, dayNum);
                const globalIndex = wIdx * 7 + (dayNum - 1);
                const dateStr = addDaysStr(startDate, globalIndex - anchorOffset);
                slots.set(`${wIdx}-${dayNum}`, { dd, wIdx, dayNum, dateStr, hasContent: dayHasContent(dd) });
            }
        }

        // A day can hold this program in EITHER slot: as the client's primary
        // routine, or as the second routine alongside another program. Matching
        // only the top-level `sourceProgramId` meant edits to a program assigned
        // as a second routine never reached the clients holding it.
        const existing = await ClientWorkout.find({
            clientId: client._id,
            $or: [
                { sourceProgramId: program._id },
                { 'alternative.sourceProgramId': program._id },
            ],
        });
        const mainByKey = new Map();
        const altByKey  = new Map();
        for (const w of existing) {
            if (String(w.sourceProgramId || '') === String(program._id)) {
                mainByKey.set(`${w.sourceWeek}-${w.sourceDayNum}`, w);
            }
            if (String(w.alternative?.sourceProgramId || '') === String(program._id)) {
                altByKey.set(`${w.alternative.sourceWeek}-${w.alternative.sourceDayNum}`, w);
            }
        }

        const clientSlot = viaAlt ? 'alternative' : 'main';

        // 1) UPDATE existing & CREATE new program days (future, content slots only).
        for (const [key, slot] of slots) {
            if (!slot.hasContent || slot.dateStr < todayStr) continue;
            const fields = programDayToWorkout(slot.dd, program._id, slot.wIdx, slot.dayNum);
            const curMain = mainByKey.get(key);
            const curAlt  = altByKey.get(key);

            if (curMain) {
                if (!isProtectedWorkout(curMain)) {
                    Object.assign(curMain, fields);
                    await curMain.save();
                    summary.updated++;
                }
            }
            if (curAlt) {
                if (!isAltProtected(curAlt)) {
                    applyAltFields(curAlt, fields, program._id, slot.wIdx, slot.dayNum);
                    await curAlt.save();
                    summary.updated++;
                }
            }
            if (!curMain && !curAlt) {
                const occupied = await ClientWorkout.findOne({ clientId: client._id, date: slot.dateStr });
                if (clientSlot === 'alternative') {
                    // The second routine is additive by definition: it may land on a
                    // date that already has the primary program, or on an empty one.
                    const doc = occupied || new ClientWorkout({ clientId: client._id, date: slot.dateStr });
                    if (doc.alternative?.exercises?.length && !isAltProtected(doc)) {
                        // someone else's second routine already here — leave it alone
                        if (String(doc.alternative.sourceProgramId || '') !== String(program._id)) continue;
                    }
                    applyAltFields(doc, fields, program._id, slot.wIdx, slot.dayNum);
                    await doc.save();
                    summary.created++;
                } else {
                    // New primary day — never clobber whatever already sits on that date.
                    if (occupied) continue;
                    await ClientWorkout.create({ clientId: client._id, date: slot.dateStr, ...fields });
                    summary.created++;
                }
            }
        }

        // 2) REMOVE days dropped/emptied from the program (future & untouched only).
        for (const w of existing) {
            const inMain = String(w.sourceProgramId || '') === String(program._id);
            const inAlt  = String(w.alternative?.sourceProgramId || '') === String(program._id);
            if (w.date < todayStr) continue;

            if (inMain) {
                const slot = slots.get(`${w.sourceWeek}-${w.sourceDayNum}`);
                if (!(slot && slot.hasContent) && !isProtectedWorkout(w)) {
                    // Deleting the DOCUMENT would take the day's second routine with
                    // it — another program's work, destroyed by an edit to this one.
                    // Clear only this program's slot and keep the document alive.
                    if ((w.alternative?.exercises?.length || 0) > 0) {
                        w.title = ''; w.exercises = []; w.isRest = false; w.restType = '';
                        w.warmup = ''; w.warmupItems = []; w.cooldown = ''; w.cooldownItems = [];
                        w.sourceProgramId = null; w.sourceWeek = null; w.sourceDayNum = null;
                        w.chosenBlock = 'alternative';   // only one routine left to do
                        await w.save();
                    } else {
                        await ClientWorkout.deleteOne({ _id: w._id });
                    }
                    summary.removed++;
                    continue;
                }
            }
            if (inAlt) {
                const slot = slots.get(`${w.alternative.sourceWeek}-${w.alternative.sourceDayNum}`);
                if (!(slot && slot.hasContent) && !isAltProtected(w)) {
                    w.alternative = { label: '', exercises: [], sourceProgramId: null,
                                      sourceWeek: null, sourceDayNum: null, manualEdit: false };
                    if (w.chosenBlock === 'alternative') w.chosenBlock = 'main';
                    await w.save();
                    summary.removed++;
                }
            }
        }
    }
    return summary;
};

// ==========================================================================
// --- PROTECTED: Programs ---
// ==========================================================================

app.get('/api/programs', authenticateToken, async (req, res) => {
    try {
        // Superadmin sees every trainer's programs; everyone else sees only their
        // own. Unowned programs stay superadmin-only on purpose — treating them as
        // shared would expose one trainer's library to the others.
        const query = (await isSuperadmin(req)) ? {} : { trainerId: req.user.id };
        const programs = await Program.find(query).sort({ createdAt: -1 });
        res.json(programs);
    } catch (error) {
        console.error('Error fetching programs:', error);
        res.status(500).json({ message: 'Error fetching programs', error});
    }
});

// May the caller act on this program? Owner or superadmin. Kept separate from
// canTouchClient because programs and clients have different ownership rules.
const canTouchProgram = async (req, program) => {
    if (!program) return false;
    if (await isSuperadmin(req)) return true;
    return String(program.trainerId || '') === String(req.user.id);
};

app.post('/api/programs', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const { name, description, tags, weeks } = req.body;
        const program = new Program({
            name,
            description: description || "",
            tags: tags || "Borrador",
            weeks: weeks || [],
            clientCount: 0,
            trainerId: req.user.id,   // creator owns it
        });
        await program.save();
        res.json(program);
    } catch (error) {
        console.error('Error creating program:', error);
        res.status(500).json({ message: 'Error creating program', error });
    }
});

app.put('/api/programs/:id', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const { id } = req.params;
        const program = await Program.findById(id);
        if (!program) return res.status(404).json({ message: 'Program not found' });
        if (!(await canTouchProgram(req, program))) {
            return res.status(403).json({ message: 'Este programa pertenece a otro entrenador.' });
        }

        // Assign each top-level field explicitly so Mongoose tracks the changes
        const { name, description, tags, weeks } = req.body;
        if (name      !== undefined) program.name        = name;
        if (description !== undefined) program.description = description;
        if (tags      !== undefined) program.tags        = tags;
        if (weeks     !== undefined) program.weeks       = weeks;
        program.updatedAt = Date.now();

        // markModified is required for Map-of-Mixed fields so Mongoose
        // doesn't skip them during dirty-tracking
        program.markModified('weeks');
        await program.save();

        // Auto-propagate the edit to every client who has this program assigned —
        // but only when the day grid actually changed (a rename can't move days).
        // The cutoff uses the trainer's local date (X-Client-Date header) so the
        // "future only" rule matches what the trainer sees. Non-fatal: a sync
        // failure must never fail the program save itself.
        let sync = null;
        if (weeks !== undefined) {
            try {
                const hdr = req.headers['x-client-date'];
                const todayStr = (typeof hdr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(hdr))
                    ? hdr
                    : new Date().toISOString().slice(0, 10);
                sync = await syncProgramToClients(program, todayStr);
            } catch (e) {
                console.error('Program sync failed (program still saved):', e.message);
            }
        }

        // flattenMaps: true converts the `days` Map to a plain object. Without it,
        // .toObject() leaves `days` as a JS Map, and spreading into a plain object
        // hides it from Express's toJSON path, so JSON.stringify serializes each
        // Map to `{}` — the response would come back with every day wiped, which
        // then poisons the client's programsCache and erases days on the next save.
        res.json({ ...program.toObject({ flattenMaps: true }), _sync: sync });
    } catch (error) {
        console.error('Error updating program:', error);
        res.status(500).json({ message: 'Error updating program', error });
    }
});

// Which clients actually receive auto-sync for this program, and which ones carry
// the program only as a legacy `program` NAME string with no assignedProgram link.
// The unlinked ones silently miss every program edit — the builder surfaces them
// so the trainer can re-assign once and turn auto-sync on for good.
app.get('/api/programs/:id/assignment-status', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        // Reveals which clients a program is assigned to — same ownership rule.
        const _prog = await Program.findById(req.params.id).select('trainerId');
        if (!_prog) return res.status(404).json({ message: 'Program not found' });
        if (!(await canTouchProgram(req, _prog))) {
            return res.status(403).json({ message: 'Este programa pertenece a otro entrenador.' });
        }
        const program = await Program.findById(req.params.id).select('name').lean();
        if (!program) return res.status(404).json({ message: 'Program not found' });

        const clients = await User.find({ role: 'client', isDeleted: { $ne: true } })
            .select('name lastName program assignedProgram assignedProgramAlt').lean();

        const linked = [], unlinked = [];
        for (const c of clients) {
            const label = `${c.name || ''} ${c.lastName || ''}`.trim() || 'Cliente';
            // Either link counts: auto-sync now visits a client for their primary
            // program AND for a second one assigned to the alternative slot, so the
            // banner must say "covered" for both — otherwise it would warn about
            // clients who are in fact being kept up to date.
            const viaMain = String(c.assignedProgram?.programId    || '') === String(program._id);
            const viaAlt  = String(c.assignedProgramAlt?.programId || '') === String(program._id);
            if (viaMain || viaAlt) {
                const lk = viaMain ? c.assignedProgram : c.assignedProgramAlt;
                linked.push({ _id: c._id, name: label, startDate: lk?.startDate || null,
                              slot: viaMain ? 'main' : 'alternative' });
            } else if (!c.assignedProgram?.programId && c.program && c.program === program.name) {
                // Same program by name, but no link → auto-sync cannot reach them.
                unlinked.push({ _id: c._id, name: label });
            }
        }
        res.json({ programName: program.name, linked, unlinked });
    } catch (e) {
        console.error('assignment-status error:', e.message);
        res.status(500).json({ message: 'Error fetching assignment status' });
    }
});

// Record (or clear) which program is assigned to a client. Drives the auto-sync
// above: a client is only re-synced if assignedProgram.programId points here.
app.put('/api/clients/:clientId/assigned-program', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const { clientId } = req.params;
        const { programId, startDate, anchorOffset, slot } = req.body;
        const link = (programId && startDate)
            ? { programId, startDate, anchorOffset: anchorOffset || 0 }
            : { programId: null, startDate: null, anchorOffset: 0 };
        // `slot` mirrors the workout write: 'alternative' records the client's
        // SECOND program, leaving the first link alone.
        const field = slot === 'alternative' ? 'assignedProgramAlt' : 'assignedProgram';
        const user = await User.findByIdAndUpdate(clientId, { [field]: link }, { new: true });
        if (!user) return res.status(404).json({ message: 'Client not found' });
        res.json({ ok: true, assignedProgram: user.assignedProgram, assignedProgramAlt: user.assignedProgramAlt });
    } catch (e) {
        console.error('Error setting assigned program:', e.message);
        res.status(500).json({ message: 'Error setting assigned program' });
    }
});

app.delete('/api/programs/:id', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const { id } = req.params;
        const program = await Program.findById(id);
        if (!program) return res.status(404).json({ message: 'Program not found' });
        if (!(await canTouchProgram(req, program))) {
            return res.status(403).json({ message: 'Este programa pertenece a otro entrenador.' });
        }
        await Program.findByIdAndDelete(id);
        res.json({ message: 'Program deleted' });
    } catch (error) {
        console.error('Error deleting program:', error);
        res.status(500).json({ message: 'Error deleting program', error });
    }
});

// ==========================================================================
// --- PROTECTED: Groups ---
// ==========================================================================

app.get('/api/groups', authenticateToken, async (req, res) => {
    try {
        const groups = await Group.find().sort({ name: 1 });
        res.json(groups);
    } catch (e) { res.status(500).json({ message: 'Error fetching groups' }); }
});

app.post('/api/groups', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        const { name } = req.body;
        const existing = await Group.findOne({ name });
        if (existing) return res.status(400).json({ message: 'Group already exists' });
        const group = new Group({ name, createdBy: req.user.id });
        await group.save();
        res.json(group);
    } catch (e) { res.status(500).json({ message: 'Error creating group' }); }
});

app.delete('/api/groups/:id', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    try {
        await Group.findByIdAndDelete(req.params.id);
        res.json({ message: 'Group deleted' });
    } catch (e) { res.status(500).json({ message: 'Error deleting group' }); }
});

// ==========================================================================
// --- PROTECTED: Notifications ---
// ==========================================================================

// GET unread count (MUST be before :id route)
// Notification scope: a trainer sees their own; the superadmin sees every
// trainer's, so oversight includes activity from the whole roster.
const notifScope = async (req) => (await isSuperadmin(req)) ? {} : { trainerId: req.user.id };

// ==========================================================================
// --- LIVE SESSIONS: ICE / TURN CONFIGURATION ---
// ==========================================================================
// STUN alone fails for roughly 10-20% of real connections: symmetric NAT, which
// is common on cellular carriers, cannot be traversed without a relay. TURN is
// that relay, and it is the only part of WebRTC that costs money — you pay for
// bandwidth that actually gets relayed.
//
// Credentials are minted SERVER-SIDE and never shipped in the bundle. Anyone
// holding a TURN credential can use the relay as free bandwidth on your bill.

const STUN_ONLY = [{ urls: 'stun:stun.l.google.com:19302' }];

// Upstream credentials are short-lived but not per-request. Caching them means
// one call to the provider every few minutes no matter how many clients ask,
// which keeps you off their rate limits and takes their latency out of the path
// at the exact moment a call is being set up.
let iceCache = { servers: null, expires: 0 };
const ICE_CACHE_MS = 5 * 60 * 1000;

/**
 * Fetch ICE servers from the configured provider.
 *
 * Provider-agnostic by design: every one of these returns the same shape to the
 * caller, so switching is a matter of changing this one function. Metered is the
 * default; Twilio and Cloudflare are documented in docs/07-live-sessions-webrtc.md.
 */
const fetchIceServers = async () => {
    const key = process.env.TURN_API_KEY;
    const app = process.env.TURN_APP;
    if (!key || !app) return null;                  // not configured — caller degrades

    // TURN_API_URL overrides the endpoint: another provider, another region, or a
    // self-hosted credential service later. {app} and {key} are substituted.
    const url = (process.env.TURN_API_URL
        || 'https://{app}.metered.live/api/v1/turn/credentials?apiKey={key}')
        .replace('{app}', encodeURIComponent(app))
        .replace('{key}', encodeURIComponent(key));

    // A slow provider must never hold up a call. Better to start with STUN and
    // maybe fail than to make the user stare at "Llamando…" for ten seconds.
    const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error(`TURN provider returned ${r.status}`);

    const body = await r.json();
    // Metered returns a bare array; normalise defensively so a provider change or
    // a response-shape change cannot hand the browser something it will reject.
    const list = Array.isArray(body) ? body : (body.iceServers || body.ice_servers || []);
    const servers = list.filter((x) => x && x.urls);
    if (!servers.length) throw new Error('TURN provider returned no usable servers');
    return servers;
};

/**
 * Call history for one client (trainer view) or for oneself (client view).
 *
 * Authorized with canTouchClient() — the SAME rule as every other client-data
 * endpoint. resolveCallTarget() governs who may *place* a call; who may *read the
 * history* is ordinary data access, so it uses the ordinary rule.
 */
app.get('/api/calls', authenticateToken, async (req, res) => {
    if (!LIVE_SESSIONS_ENABLED) return res.status(404).json({ enabled: false, message: 'Las sesiones en vivo están desactivadas.' });
    try {
        const clientId = req.query.clientId || req.user.id;
        if (!mongoose.isValidObjectId(clientId)) {
            return res.status(400).json({ message: 'Cliente inválido.' });
        }
        if (!(await canTouchClient(req, clientId))) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const limit = Math.min(parseInt(req.query.limit, 10) || 25, 100);

        // Either side of the call — a client may have rung the trainer back.
        const calls = await CallSession.find({
            $or: [{ callerId: clientId }, { calleeId: clientId }],
            status: { $in: ['ended', 'declined', 'missed', 'failed'] },   // no live rows
        })
            .sort({ startedAt: -1 })
            .limit(limit)
            .select('callerId calleeId callerName calleeName status startedAt answeredAt endedAt durationSec connectionType')
            .lean();

        // Tell the UI which way the call went, so it can render "Saliente"/"Entrante"
        // from the CLIENT's point of view without leaking any other identifiers.
        res.json(calls.map((c) => ({
            _id: c._id,
            direction: String(c.callerId) === String(clientId) ? 'outgoing' : 'incoming',
            withName: String(c.callerId) === String(clientId) ? c.calleeName : c.callerName,
            status: c.status,
            startedAt: c.startedAt,
            durationSec: c.durationSec,
            connectionType: c.connectionType,
        })));
    } catch (err) {
        console.error('Error fetching calls:', err);
        res.status(500).json({ message: 'Error al cargar el historial de sesiones.' });
    }
});

app.get('/api/rtc/ice', authenticateToken, async (req, res) => {
    // Refuse BEFORE the cache and the provider call: with the feature off this
    // route must never spend a Metered request or hand out relay credentials.
    if (!LIVE_SESSIONS_ENABLED) return res.status(404).json({ enabled: false, message: 'Las sesiones en vivo están desactivadas.' });
    // Cache hit — no upstream call, no latency.
    if (iceCache.servers && Date.now() < iceCache.expires) {
        return res.json({ iceServers: iceCache.servers, cached: true });
    }
    try {
        const servers = await fetchIceServers();
        if (!servers) {
            // No TURN configured (local dev, or before you sign up). STUN-only still
            // connects on the same network, so development keeps working.
            return res.json({ iceServers: STUN_ONLY, turn: false });
        }
        // Always keep STUN in the list: a host or server-reflexive candidate is far
        // cheaper than a relayed one, and ICE will prefer it when it works.
        iceCache = { servers: [...STUN_ONLY, ...servers], expires: Date.now() + ICE_CACHE_MS };
        res.json({ iceServers: iceCache.servers, turn: true });
    } catch (err) {
        // Degrade rather than fail. A call that MIGHT work peer-to-peer is strictly
        // better than no call at all, and this is exactly when the provider being
        // down should hurt least. Never log the credentials themselves.
        console.error('[rtc] ICE provider failed:', err.message);
        res.json({ iceServers: STUN_ONLY, turn: false, degraded: true });
    }
});

app.get('/api/notifications/unread-count', authenticateToken, async (req, res) => {
    try {
        const count = await Notification.countDocuments({ ...(await notifScope(req)), isRead: false });
        res.json({ count });
    } catch (error) {
        console.error('Error fetching unread count:', error);
        res.status(500).json({ message: 'Error fetching unread count' });
    }
});

// Mark ALL as read
app.put('/api/notifications/read-all', authenticateToken, async (req, res) => {
    try {
        await Notification.updateMany({ ...(await notifScope(req)), isRead: false }, { isRead: true });
        res.json({ message: 'All marked as read' });
    } catch (error) {
        console.error('Error marking all as read:', error);
        res.status(500).json({ message: 'Error marking all as read' });
    }
});

// GET all notifications for the logged-in trainer
app.get('/api/notifications', authenticateToken, async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);
        const skip  = Math.max(parseInt(req.query.skip, 10) || 0, 0);
        const filter = req.query.filter;

        const query = { ...(await notifScope(req)) };
        if (filter === 'unread') {
            query.isRead = false;
        } else if (filter === '7days') {
            const sevenDaysAgo = new Date();
            sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
            query.createdAt = { $gte: sevenDaysAgo };
        }

        // Fetch one extra to detect whether more pages exist.
        const docs = await Notification.find(query)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit + 1);
        const hasMore = docs.length > limit;
        let notifications = hasMore ? docs.slice(0, limit) : docs;

        // For the superadmin the feed spans every trainer, so each row needs to say
        // whose client it came from. Resolved in one query, not per notification.
        if (await isSuperadmin(req)) {
            const ids = [...new Set(notifications.map(n => String(n.trainerId)).filter(Boolean))];
            const trainers = await User.find({ _id: { $in: ids } }).select('name lastName');
            const nameById = Object.fromEntries(
                trainers.map(t => [String(t._id), `${t.name || ''} ${t.lastName || ''}`.trim()])
            );
            notifications = notifications.map(n => ({
                ...n.toObject(),
                trainerName: nameById[String(n.trainerId)] || '',
            }));
        }
        res.json({ notifications, hasMore });
    } catch (error) {
        console.error('Error fetching notifications:', error);
        res.status(500).json({ message: 'Error fetching notifications' });
    }
});

// Mark ONE as read
app.put('/api/notifications/:id/read', authenticateToken, async (req, res) => {
    try {
        // H-6: Only mark read if this notification belongs to the requesting trainer
        // (the superadmin may mark any, since they receive every trainer's feed).
        const updated = await Notification.findOneAndUpdate(
            { _id: req.params.id, ...(await notifScope(req)) },
            { isRead: true }
        );
        if (!updated) return res.status(404).json({ message: 'Notification not found' });
        res.json({ message: 'Marked as read' });
    } catch (error) {
        console.error('Error marking notification as read:', error);
        res.status(500).json({ message: 'Error marking notification as read' });
    }
});

// ==========================================================================
// --- PROTECTED: Client Equipment ---
// ==========================================================================

app.get('/api/equipment', authenticateToken, async (req, res) => {
    try {
        const user = await User.findById(req.user.id).select('equipment');
        res.json(user?.equipment || {});
    } catch (e) { res.status(500).json({ message: 'Error fetching equipment' }); }
});

app.put('/api/equipment', authenticateToken, async (req, res) => {
    try {
        const { equipment } = req.body;
        const user = await User.findByIdAndUpdate(req.user.id, { equipment }, { new: true })
            .select('name lastName email');

        // Notify the trainer when a CLIENT updates their equipment — throttled so a
        // setup session (which auto-saves on every change) collapses into one notice.
        if (req.user.role === 'client' && user) {
            const TWO_HOURS = 2 * 60 * 60 * 1000;
            const recent = await Notification.findOne({
                clientId: user._id,
                type: 'equipment_updated',
                createdAt: { $gte: new Date(Date.now() - TWO_HOURS) },
            });
            if (!recent) {
                const clientName = `${user.name || ''}${user.lastName ? ' ' + user.lastName : ''}`.trim() || user.email;
                await createNotification({
                    clientId: user._id,
                    clientName,
                    type: 'equipment_updated',
                    title: `${clientName} actualizó su equipo`,
                    message: 'Revisa su equipo y pesos disponibles.',
                    data: { equipment },
                });
            }
        }
        res.json({ message: 'Equipment saved' });
    } catch (e) { res.status(500).json({ message: 'Error saving equipment' }); }
});

// ==========================================================================
// --- PUBLIC CONTACT / INTEREST FORM (no auth required) ---
// ==========================================================================
const contactLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 5, message: { message: 'Demasiados mensajes. Intenta más tarde.' } });

app.post('/api/contact', contactLimiter, async (req, res) => {
    const { name, email, phone, message, _honeypot, _formLoadTime } = req.body;

    // ── Bot defenses ──────────────────────────────────────────────────────
    // 1) Honeypot: hidden field that real users never fill; bots always do
    if (_honeypot) {
        // Silent accept so bots think they succeeded
        return res.json({ message: 'Mensaje enviado correctamente.' });
    }
    // 2) Timing check: real humans take at least 4 seconds to fill a form
    const elapsed = Date.now() - Number(_formLoadTime || 0);
    if (elapsed < 4000) {
        return res.status(429).json({ message: 'Enviado demasiado rápido. Por favor intenta de nuevo.' });
    }
    // ─────────────────────────────────────────────────────────────────────

    if (!name || !email || !message) {
        return res.status(400).json({ message: 'Nombre, email y mensaje son requeridos.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ message: 'Email inválido.' });
    }
    if (message.length > 1000) {
        return res.status(400).json({ message: 'El mensaje no puede superar 1000 caracteres.' });
    }

    // Order matters: PERSIST FIRST, then email. Emailing first meant a transient
    // Resend failure threw before the notification was written — the prospect saw
    // an error and the lead vanished with no record anywhere. The notification is
    // the durable copy (it carries the full message in `data`), so it must land
    // even when mail delivery is broken.
    try {
        // Route to the site owner (superadmin) rather than whichever trainer Mongo
        // happens to return first — a landing-page inquiry belongs to the owner,
        // not to an arbitrary staff account.
        const owner = await User.findOne({ isSuperadmin: true }).select('_id').lean()
                   || await User.findOne({ role: 'trainer' }).select('_id').lean();

        if (owner) {
            await Notification.create({
                trainerId:  owner._id,
                clientId:   null,
                clientName: name,
                type:       'contact_inquiry',
                title:      'envió un mensaje de interés',
                message:    `${email}${phone ? ' · ' + phone : ''} — ${message.slice(0, 120)}${message.length > 120 ? '…' : ''}`,
                data:       { name, email, phone: phone || '', message }
            });
        } else {
            console.error('Contact form: no superadmin or trainer to notify.');
        }
    } catch (err) {
        // Nothing persisted — this is the only real failure, so surface it.
        console.error('Contact form: could not save inquiry:', err);
        return res.status(500).json({ message: 'Error enviando el mensaje. Intenta más tarde.' });
    }

    // Email is best-effort. A delivery failure must not lose the lead or show the
    // sender an error, because the inquiry is already safely recorded above.
    let emailSent = true;
    try {
        const safe = {
            name:    escapeEmailHtml(name),
            email:   escapeEmailHtml(email),
            phone:   escapeEmailHtml(phone),
            message: escapeEmailHtml(message),
        };
        await sendEmail({
            from: 'FitBySuárez <noreply@fitbysuarez.com>',
            to: process.env.GMAIL_USER,
            // Lets you hit Reply and actually reach the prospect. Without this,
            // replies went to the unmonitored noreply@ mailbox.
            replyTo: email,
            subject: `Nuevo interesado: ${name}`,
            html: `
                <div style="font-family:sans-serif;max-width:560px;margin:auto;background:#1C1C1E;padding:32px;border-radius:12px;color:#fff;">
                    <h2 style="color:#FFDB89;margin-top:0;">📩 Nuevo mensaje de interés</h2>
                    <table style="width:100%;border-collapse:collapse;">
                        <tr><td style="padding:8px 0;color:#FFDB89;font-weight:bold;width:110px;">Nombre</td><td style="padding:8px 0;">${safe.name}</td></tr>
                        <tr><td style="padding:8px 0;color:#FFDB89;font-weight:bold;">Email</td><td style="padding:8px 0;"><a href="mailto:${safe.email}" style="color:#FFDB89;">${safe.email}</a></td></tr>
                        ${phone ? `<tr><td style="padding:8px 0;color:#FFDB89;font-weight:bold;">Teléfono</td><td style="padding:8px 0;">${safe.phone}</td></tr>` : ''}
                        <tr><td style="padding:8px 0;color:#FFDB89;font-weight:bold;vertical-align:top;">Mensaje</td><td style="padding:8px 0;white-space:pre-wrap;">${safe.message}</td></tr>
                    </table>
                </div>
            `
        });
    } catch (err) {
        emailSent = false;
        console.error('Contact form: email delivery failed (inquiry still saved):', err.message);
    }

    // `_emailFailed` is diagnostic only — the sender always sees success because
    // their message really was received.
    res.json({ message: 'Mensaje enviado correctamente.', ...(emailSent ? {} : { _emailFailed: true }) });
});

// ==========================================================================
// --- STRIPE ROUTES ---
// ==========================================================================

// Helper: find or create a Stripe Customer for a client user
const getOrCreateStripeCustomer = async (clientUser) => {
    if (clientUser.stripeCustomerId) {
        try { return await stripe.customers.retrieve(clientUser.stripeCustomerId); } catch (_) {}
    }
    const customer = await stripe.customers.create({
        name:  `${clientUser.name} ${clientUser.lastName || ''}`.trim(),
        email: clientUser.email,
        metadata: { clientId: clientUser._id.toString() },
    });
    await User.findByIdAndUpdate(clientUser._id, { stripeCustomerId: customer.id });
    return customer;
};

// ==========================================================================
// --- PUBLIC SELF-SERVE SIGNUP (pricing page → Stripe → auto-create account)
// ==========================================================================

// EDIT these to match your real offering. `mode` is 'subscription' (recurring
// monthly) or 'payment' (one-time). Amounts are in USD.
const SIGNUP_PLANS = [
    { id: 'monthly',       label: 'Coaching mensual',  amount: 99,  mode: 'subscription', blurb: 'Entrenamiento + nutrición personalizados, con ajustes cada semana. Se renueva cada mes.' },
    {
        id: 'progressions3', label: '3 Progresiones', amount: 260, mode: 'payment',
        blurb: 'Tres progresiones de programa completas en un solo pago. Sin renovación.',
        // ─────────────────────────────────────────────────────────────────────────────
        //  EDITA AQUÍ ↓  — Este texto aparece al pulsar "Más información" en el plan $260.
        //  Explica qué es una "progresión". Usa saltos de línea normales para párrafos.
        // ─────────────────────────────────────────────────────────────────────────────
        moreInfo: `Una "progresión" es un bloque de entrenamiento diseñado para un objetivo específico (normalmente ~4 semanas).

Cada progresión sube la dificultad de forma planificada — más peso, más volumen o nuevos ejercicios — para que sigas avanzando sin estancarte.

Con este plan recibes 3 progresiones consecutivas: empezamos donde estás hoy y construimos sobre cada bloque. Es un pago único, sin renovación automática.`,
    },
];
const findSignupPlan = (id) => SIGNUP_PLANS.find(p => p.id === id);

// Create the client account + send the activation email + record the paid invoice.
// Called from the Stripe webhook once a self-serve checkout completes. Idempotent:
// safe to run twice for the same session (Stripe retries webhooks).
// Activation email (set-your-password link) for a freshly created self-signup account.
async function sendActivationEmail(client, inviteRawToken) {
    const inviteLink = `${APP_URL}/?invite=${inviteRawToken}`;
    try {
        await sendEmail({
            from: 'FitBySuárez <noreply@fitbysuarez.com>',
            to: client.email,
            subject: '¡Bienvenido a FitBySuárez! — Activa tu cuenta',
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background: #0a0a0a; color: #f5f5f5;">
                    <div style="text-align: center; margin-bottom: 30px; padding: 20px 0; border-bottom: 1px solid #FFDB8930;">
                        <h1 style="color: #FFDB89; margin: 0; font-size: 28px; letter-spacing: 2px;">FitBySuárez</h1>
                    </div>
                    <div style="background: #1c1c1e; border: 1px solid #FFDB8930; border-radius: 12px; padding: 30px;">
                        <h2 style="color: #FFDB89; margin-top: 0;">¡Hola, ${client.name}!</h2>
                        <p style="color: #ccc; line-height: 1.7;">Gracias por unirte a <strong style="color: #FFDB89;">FitBySuárez</strong>. Tu pago se procesó con éxito. Haz clic abajo para activar tu cuenta y crear tu contraseña.</p>
                        <div style="text-align: center; margin: 30px 0;">
                            <a href="${inviteLink}" style="display: inline-block; background: #FFDB89; color: #030303; padding: 16px 36px; text-decoration: none; border-radius: 10px; font-weight: 900; font-size: 16px;">Activar mi cuenta</a>
                        </div>
                        <p style="color: #888; font-size: 13px;">O copia este enlace: <span style="color:#FFDB89; word-break:break-all;">${inviteLink}</span></p>
                        <p style="color: #ef4444; font-size: 13px; margin-top: 20px;"><strong>El enlace expira en 7 días.</strong></p>
                    </div>
                </div>`,
        });
    } catch (e) { console.error('[signup] activation email failed', e.message); }
}

// Generic self-serve provisioning — shared by Stripe and PayPal. Creates the client
// account (if new) + records the paid invoice + sends the activation email. Idempotent
// via `dedupeQuery` (so webhook/finalize retries don't double-charge or double-create).
// opts: { email, name, lastName, planId, amount, method, stripeCustomerId, dedupeQuery, paymentFields }
async function provisionSignupAccount(opts) {
    const email = (opts.email || '').toLowerCase().trim();
    if (!email) { console.error('[signup] provision with no email'); return null; }
    if (opts.dedupeQuery && await Payment.findOne(opts.dedupeQuery)) return null; // already done

    // A self-serve signup from the public website belongs to the OWNER, not to
    // whichever trainer Mongo happened to return first. With more than one trainer
    // that lottery would hand a paying customer — and their payment record — to a
    // colleague, and the buyer would land in the wrong person's roster.
    const trainer = await User.findOne({ isSuperadmin: true }).select('_id').lean()
                 || await User.findOne({ role: { $in: ['trainer', 'admin'] } }).select('_id').lean();
    if (!trainer) { console.error('[signup] no superadmin/trainer to own the new client'); return null; }

    const plan   = findSignupPlan(opts.planId);
    const amount = opts.amount != null ? opts.amount : (plan?.amount || 0);
    const today  = new Date().toISOString().split('T')[0];

    let client = await User.findOne({ email });
    let inviteRawToken = null;
    if (!client) {
        inviteRawToken = crypto.randomBytes(32).toString('hex');
        client = new User({
            name: opts.name || 'Nuevo', lastName: opts.lastName || '', email,
            password: await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10),
            isFirstLogin: true, role: 'client', trainerId: trainer._id,
            ...(opts.stripeCustomerId ? { stripeCustomerId: opts.stripeCustomerId } : {}),
            inviteToken: crypto.createHash('sha256').update(inviteRawToken).digest('hex'),
            inviteExpires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        });
        await client.save();
        await createNotification({
            clientId: client._id,
            clientName: `${client.name} ${client.lastName || ''}`.trim(),
            type: 'client_created',
            title: 'se registró y pagó en línea',
            message: `${email}${plan ? ` · ${plan.label}` : ''} · $${amount} · ${opts.method}`,
        });
    }

    await new Payment({
        clientId: client._id, trainerId: trainer._id,
        amount, status: 'paid', method: opts.method, paidDate: today, dueDate: today,
        periodLabel: plan?.label || '',
        type: plan?.mode === 'subscription' ? 'subscription' : 'one_time',
        planLabel: plan?.label || '',
        ...(opts.paymentFields || {}),
    }).save();

    if (inviteRawToken) await sendActivationEmail(client, inviteRawToken);
    return client;
}

// Stripe adapter — called from the Stripe webhook on checkout.session.completed.
async function provisionSelfSignupClient(session) {
    const md = session.metadata || {};
    await provisionSignupAccount({
        email: md.email || session.customer_details?.email,
        name: md.name, lastName: md.lastName, planId: md.planId,
        amount: session.amount_total != null ? session.amount_total / 100 : null,
        method: 'stripe',
        stripeCustomerId: session.customer || null,
        dedupeQuery: { stripeCheckoutSessionId: session.id },
        paymentFields: {
            stripeCheckoutSessionId: session.id,
            stripeSubscriptionId: session.subscription || null,
            stripePaymentIntentId: session.payment_intent || null,
        },
    });
}

// Public: list the plans shown on the pricing page.
app.get('/api/signup/plans', (req, res) => res.json(SIGNUP_PLANS));

// Public: start a self-serve checkout. Body: { name, lastName, email, planId }
// On success Stripe fires checkout.session.completed → provisionSelfSignupClient().
app.post('/api/signup/checkout', authLimiter, async (req, res) => {
    if (!stripeReady(res)) return;
    try {
        const { name, lastName, email, planId } = req.body;
        const cleanEmail = (email || '').toLowerCase().trim();
        if (!name || !cleanEmail || !planId) return res.status(400).json({ message: 'Nombre, email y plan son requeridos.' });
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail)) return res.status(400).json({ message: 'Email inválido.' });

        const plan = findSignupPlan(planId);
        if (!plan) return res.status(400).json({ message: 'Plan no válido.' });

        if (await User.findOne({ email: cleanEmail })) {
            return res.status(409).json({ message: 'Ya existe una cuenta con ese email. Inicia sesión.' });
        }

        const isRecurring = plan.mode === 'subscription';
        const session = await stripe.checkout.sessions.create({
            mode: isRecurring ? 'subscription' : 'payment',
            customer_email: cleanEmail,
            line_items: [{
                price_data: {
                    currency: 'usd',
                    unit_amount: Math.round(plan.amount * 100),
                    product_data: { name: `FitBySuárez — ${plan.label}` },
                    ...(isRecurring ? { recurring: { interval: 'month' } } : {}),
                },
                quantity: 1,
            }],
            success_url: `${APP_URL}/signup.html?status=success`,
            cancel_url:  `${APP_URL}/signup.html?status=cancelled`,
            metadata: { signup: 'true', name, lastName: lastName || '', email: cleanEmail, planId, planLabel: plan.label },
        });
        res.json({ checkoutUrl: session.url });
    } catch (e) {
        console.error('Signup checkout error:', e);
        res.status(500).json({ message: e.message || 'Error iniciando el pago.' });
    }
});

// ── ATH Móvil (manual confirmation) ──────────────────────────────────────────
// ATH Móvil has no self-serve payment API without a merchant (Business) account,
// so this path cannot be automated the way Stripe and PayPal are. It is honest
// about that: the client is given a handle, an amount and a reference code, and
// the trainer confirms once the transfer actually lands.
//
// Crucially it keeps the same rule as every other path — NO account is created
// until the money is confirmed. A PendingSignup holds the details in the meantime.
//
// When a real ATH Móvil Business account exists, the confirm step becomes an API
// call and the rest of this flow is unchanged.

/** Who collects the money, and under which handle. */
const athMovilPayee = async () => {
    const trainer = await User.findOne({ isSuperadmin: true }).select('paymentHandles name').lean()
                 || await User.findOne({ role: { $in: ['trainer', 'admin'] } }).select('paymentHandles name').lean();
    const ph = trainer?.paymentHandles || {};
    // The commercial account wins when present — that is the whole point of
    // keeping it in its own field.
    const handle = (ph.athMovilBusiness || ph.athMovil || '').trim();
    return { trainer, handle, phone: (ph.athMovilPhone || '').trim() };
};

// Unambiguous by design: no 0/O or 1/I, because this gets typed into a phone by
// hand and then read back off a bank statement.
const ATH_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const athRef = () => 'FBS-' + Array.from(crypto.randomBytes(6))
    .map(b => ATH_ALPHABET[b % ATH_ALPHABET.length]).join('');

// POST /api/signup/athmovil — public: start a manual ATH Móvil signup
app.post('/api/signup/athmovil', authLimiter, async (req, res) => {
    try {
        const { name, lastName, email, planId } = req.body;
        const cleanEmail = (email || '').toLowerCase().trim();
        if (!name || !cleanEmail || !planId) return res.status(400).json({ message: 'Nombre, email y plan son requeridos.' });
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail)) return res.status(400).json({ message: 'Email inválido.' });

        const plan = findSignupPlan(planId);
        if (!plan) return res.status(400).json({ message: 'Plan no válido.' });
        if (await User.findOne({ email: cleanEmail })) {
            return res.status(409).json({ message: 'Ya existe una cuenta con ese email. Inicia sesión.' });
        }

        const { handle, phone } = await athMovilPayee();
        if (!handle) {
            return res.status(503).json({ message: 'El pago por ATH Móvil no está disponible en este momento.' });
        }

        // Reuse an existing open request for the same email+plan rather than
        // minting a second code — otherwise a double click produces two codes and
        // the trainer cannot tell which one the transfer refers to.
        let pending = await PendingSignup.findOne({ email: cleanEmail, planId, kind: 'athmovil', status: 'awaiting' });
        if (!pending) {
            pending = await PendingSignup.create({
                ref: athRef(), kind: 'athmovil',
                name, lastName: lastName || '', email: cleanEmail,
                planId, amount: plan.amount, status: 'awaiting',
            });
        }

        res.json({
            ref: pending.ref, handle, phone,
            amount: plan.amount, planLabel: plan.label,
            // Recurring plans cannot auto-renew over ATH Móvil; say so plainly here
            // rather than letting someone discover it next month.
            recurring: plan.mode === 'subscription',
        });
    } catch (e) {
        console.error('ATH Móvil signup error:', e);
        res.status(500).json({ message: 'No se pudo iniciar el pago por ATH Móvil.' });
    }
});

// POST /api/signup/athmovil/claim — public: "ya envié el pago"
// Only flags it for the trainer's attention. It does NOT create anything.
app.post('/api/signup/athmovil/claim', authLimiter, async (req, res) => {
    try {
        const pending = await PendingSignup.findOneAndUpdate(
            { ref: (req.body.ref || '').trim().toUpperCase(), kind: 'athmovil', status: 'awaiting' },
            { $set: { claimedAt: new Date() } }, { new: true }
        );
        if (!pending) return res.status(404).json({ message: 'Referencia no encontrada.' });
        await createNotification({
            clientId: null, clientName: `${pending.name} ${pending.lastName || ''}`.trim() || pending.email,
            type: 'contact_inquiry',
            title: 'dice que envió un pago por ATH Móvil',
            message: `${pending.email} · $${pending.amount} · ref ${pending.ref} — confirma en Pagos`,
        });
        res.json({ status: 'ok' });
    } catch (e) {
        console.error('ATH Móvil claim error:', e);
        res.status(500).json({ message: 'Error registrando el aviso.' });
    }
});

// GET /api/signup/pending — trainer: ATH Móvil requests awaiting confirmation
app.get('/api/signup/pending', authenticateToken, authorizeRoles('trainer', 'admin'), async (req, res) => {
    try {
        const list = await PendingSignup.find({ kind: 'athmovil', status: 'awaiting' })
            .sort({ claimedAt: -1, createdAt: -1 }).lean();
        res.json(list.map(p => ({
            ref: p.ref, name: `${p.name} ${p.lastName || ''}`.trim(), email: p.email,
            amount: p.amount, planId: p.planId, planLabel: findSignupPlan(p.planId)?.label || p.planId,
            createdAt: p.createdAt, claimedAt: p.claimedAt,
        })));
    } catch (e) { res.status(500).json({ message: 'Error cargando pagos pendientes.' }); }
});

// POST /api/signup/pending/:ref/confirm — trainer: money received -> provision
app.post('/api/signup/pending/:ref/confirm', authenticateToken, authorizeRoles('trainer', 'admin'), async (req, res) => {
    try {
        // Flip to 'confirmed' FIRST, conditionally. Two taps on the button would
        // otherwise both pass a status check and provision twice; the filter makes
        // the second one a no-op. Same compare-and-swap used for call teardown.
        const pending = await PendingSignup.findOneAndUpdate(
            { ref: (req.params.ref || '').trim().toUpperCase(), kind: 'athmovil', status: 'awaiting' },
            { $set: { status: 'confirmed' } }, { new: true }
        );
        if (!pending) return res.status(404).json({ message: 'Solicitud no encontrada o ya confirmada.' });

        const client = await provisionSignupAccount({
            email: pending.email, name: pending.name, lastName: pending.lastName,
            planId: pending.planId, amount: pending.amount, method: 'ath_movil',
            dedupeQuery: { notes: `ATH Móvil ${pending.ref}` },
            paymentFields: { notes: `ATH Móvil ${pending.ref}` },
        });
        if (!client) {
            // Put it back so the trainer can retry rather than losing the request.
            await PendingSignup.updateOne({ ref: pending.ref }, { $set: { status: 'awaiting' } });
            return res.status(500).json({ message: 'No se pudo crear la cuenta. Intenta de nuevo.' });
        }
        await PendingSignup.deleteOne({ ref: pending.ref });
        res.json({ status: 'ok', clientId: client._id });
    } catch (e) {
        console.error('ATH Móvil confirm error:', e);
        res.status(500).json({ message: 'Error confirmando el pago.' });
    }
});

// POST /api/signup/pending/:ref/cancel — trainer: discard a request
app.delete('/api/signup/pending/:ref', authenticateToken, authorizeRoles('trainer', 'admin'), async (req, res) => {
    try {
        const r = await PendingSignup.deleteOne({ ref: (req.params.ref || '').trim().toUpperCase(), kind: 'athmovil' });
        if (!r.deletedCount) return res.status(404).json({ message: 'Solicitud no encontrada.' });
        res.json({ status: 'ok' });
    } catch (e) { res.status(500).json({ message: 'Error descartando la solicitud.' }); }
});

// ── Native PayPal (self-serve signup) ────────────────────────────────────────
// Money lands in the trainer's PayPal directly. Requires env: PAYPAL_CLIENT_ID,
// PAYPAL_SECRET, and optionally PAYPAL_ENV ('sandbox' | 'live', default 'live').
const PAYPAL_ENV  = process.env.PAYPAL_ENV || 'live';
const PAYPAL_BASE = PAYPAL_ENV === 'sandbox' ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com';
const paypalConfigured = () => !!(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_SECRET);
const paypalReady = (res) => {
    if (!paypalConfigured()) { res.status(503).json({ message: 'PayPal no está configurado. Agrega PAYPAL_CLIENT_ID y PAYPAL_SECRET.' }); return false; }
    return true;
};

async function paypalToken() {
    const auth = Buffer.from(`${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_SECRET}`).toString('base64');
    const r = await fetch(`${PAYPAL_BASE}/v1/oauth2/token`, {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=client_credentials',
    });
    if (!r.ok) throw new Error('PayPal auth failed');
    return (await r.json()).access_token;
}
async function paypalApi(path, method, token, body) {
    const r = await fetch(`${PAYPAL_BASE}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.message || `PayPal ${method} ${path} → ${r.status}`);
    return data;
}
// Lazily create (once) a PayPal product + monthly billing plan for a subscription
// plan, caching the resulting plan id in AppSetting so we don't recreate it.
async function getPaypalPlanId(token, plan) {
    const key = `paypal_plan_${plan.id}`;
    const cached = await AppSetting.findOne({ key });
    if (cached?.value) return cached.value;
    const product = await paypalApi('/v1/catalogs/products', 'POST', token, {
        name: `FitBySuárez — ${plan.label}`, type: 'SERVICE', category: 'EXERCISE_AND_FITNESS',
    });
    const created = await paypalApi('/v1/billing/plans', 'POST', token, {
        product_id: product.id,
        name: `FitBySuárez ${plan.label}`,
        billing_cycles: [{
            frequency: { interval_unit: 'MONTH', interval_count: 1 },
            tenure_type: 'REGULAR', sequence: 1, total_cycles: 0,
            pricing_scheme: { fixed_price: { value: plan.amount.toFixed(2), currency_code: 'USD' } },
        }],
        payment_preferences: { auto_bill_outstanding: true, setup_fee_failure_action: 'CANCEL', payment_failure_threshold: 1 },
    });
    await AppSetting.create({ key, value: created.id });
    return created.id;
}

// Public: start a PayPal signup. Body: { name, lastName, email, planId }.
// Returns { approveUrl } to redirect the browser to PayPal for approval.
app.post('/api/signup/paypal/create', authLimiter, async (req, res) => {
    if (!paypalReady(res)) return;
    try {
        const { name, lastName, email, planId } = req.body;
        const cleanEmail = (email || '').toLowerCase().trim();
        if (!name || !cleanEmail || !planId) return res.status(400).json({ message: 'Nombre, email y plan son requeridos.' });
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail)) return res.status(400).json({ message: 'Email inválido.' });
        const plan = findSignupPlan(planId);
        if (!plan) return res.status(400).json({ message: 'Plan no válido.' });
        if (await User.findOne({ email: cleanEmail })) return res.status(409).json({ message: 'Ya existe una cuenta con ese email. Inicia sesión.' });

        const token = await paypalToken();
        let ref, approveUrl, kind;

        if (plan.mode === 'subscription') {
            kind = 'subscription';
            const paypalPlanId = await getPaypalPlanId(token, plan);
            const sub = await paypalApi('/v1/billing/subscriptions', 'POST', token, {
                plan_id: paypalPlanId,
                subscriber: { name: { given_name: name, surname: lastName || '' }, email_address: cleanEmail },
                application_context: {
                    brand_name: 'FitBySuárez', user_action: 'SUBSCRIBE_NOW',
                    return_url: `${APP_URL}/signup.html?paypal=subscription`,
                    cancel_url: `${APP_URL}/signup.html?status=cancelled`,
                },
            });
            ref = sub.id;
            approveUrl = (sub.links || []).find(l => l.rel === 'approve')?.href;
        } else {
            kind = 'order';
            const order = await paypalApi('/v2/checkout/orders', 'POST', token, {
                intent: 'CAPTURE',
                purchase_units: [{ amount: { currency_code: 'USD', value: plan.amount.toFixed(2) }, description: `FitBySuárez — ${plan.label}` }],
                application_context: {
                    brand_name: 'FitBySuárez', user_action: 'PAY_NOW',
                    return_url: `${APP_URL}/signup.html?paypal=order`,
                    cancel_url: `${APP_URL}/signup.html?status=cancelled`,
                },
            });
            ref = order.id;
            approveUrl = (order.links || []).find(l => l.rel === 'approve' || l.rel === 'payer-action')?.href;
        }

        if (!ref || !approveUrl) throw new Error('PayPal no devolvió un enlace de aprobación.');
        await PendingSignup.create({ ref, kind, name, lastName: lastName || '', email: cleanEmail, planId });
        res.json({ approveUrl });
    } catch (e) {
        console.error('PayPal create error:', e);
        res.status(500).json({ message: e.message || 'Error iniciando el pago con PayPal.' });
    }
});

// Public: finalize after PayPal approval. Body: { ref, kind }.
// Captures the order / verifies the subscription, then provisions the account.
app.post('/api/signup/paypal/finalize', authLimiter, async (req, res) => {
    if (!paypalReady(res)) return;
    try {
        const { ref } = req.body;
        if (!ref) return res.status(400).json({ message: 'Falta la referencia del pago.' });
        const pending = await PendingSignup.findOne({ ref });
        if (!pending) return res.json({ status: 'ok' }); // already finalized (retry) — treat as success

        const token = await paypalToken();

        if (pending.kind === 'subscription') {
            const sub = await paypalApi(`/v1/billing/subscriptions/${ref}`, 'GET', token);
            if (!['ACTIVE', 'APPROVED'].includes(sub.status)) return res.status(402).json({ message: 'La suscripción no está activa todavía.' });
            await provisionSignupAccount({
                email: pending.email, name: pending.name, lastName: pending.lastName, planId: pending.planId,
                amount: findSignupPlan(pending.planId)?.amount, method: 'paypal',
                dedupeQuery: { paypalSubscriptionId: ref }, paymentFields: { paypalSubscriptionId: ref },
            });
        } else {
            const cap = await paypalApi(`/v2/checkout/orders/${ref}/capture`, 'POST', token, {});
            if (cap.status !== 'COMPLETED') return res.status(402).json({ message: 'El pago no se completó.' });
            const captured = parseFloat(cap.purchase_units?.[0]?.payments?.captures?.[0]?.amount?.value);
            await provisionSignupAccount({
                email: pending.email, name: pending.name, lastName: pending.lastName, planId: pending.planId,
                amount: Number.isNaN(captured) ? undefined : captured, method: 'paypal',
                dedupeQuery: { paypalOrderId: ref }, paymentFields: { paypalOrderId: ref },
            });
        }
        await PendingSignup.deleteOne({ ref });
        res.json({ status: 'ok' });
    } catch (e) {
        console.error('PayPal finalize error:', e);
        res.status(500).json({ message: e.message || 'Error confirmando el pago con PayPal.' });
    }
});

// Record a recurring PayPal subscription payment. The FIRST cycle's record was
// already created by /finalize (no saleId yet) — so we backfill that one and only
// create NEW Payment rows for month 2+. Deduped by saleId for webhook retries.
async function recordPaypalSubscriptionPayment(subId, sale) {
    const saleId = sale.id;
    if (!saleId || await Payment.findOne({ paypalSaleId: saleId })) return; // already recorded
    const original = await Payment.findOne({ paypalSubscriptionId: subId }).sort({ createdAt: 1 });
    if (!original) return;                                   // unknown subscription — ignore
    if (!original.paypalSaleId) {                            // first cycle → tag the existing record
        original.paypalSaleId = saleId;
        await original.save();
        return;
    }
    const months = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
    const now = new Date(), today = now.toISOString().split('T')[0];
    await new Payment({
        clientId: original.clientId, trainerId: original.trainerId,
        amount: parseFloat(sale.amount?.total) || original.amount,
        status: 'paid', method: 'paypal', paidDate: today, dueDate: today,
        periodLabel: `${months[now.getMonth()]} ${now.getFullYear()}`,
        type: 'subscription', planLabel: original.planLabel,
        paypalSubscriptionId: subId, paypalSaleId: saleId,
    }).save();
}

// POST /api/paypal/webhook — PayPal posts subscription lifecycle events here.
// Records renewals (PAYMENT.SALE.COMPLETED) and flags cancellations. Verified
// against PAYPAL_WEBHOOK_ID; uses the parsed JSON body (PayPal verifies the event,
// not a raw-byte signature like Stripe — so no special body middleware needed).
app.post('/api/paypal/webhook', async (req, res) => {
    if (!paypalConfigured()) return res.status(503).end();
    const webhookId = process.env.PAYPAL_WEBHOOK_ID;
    if (!webhookId) { console.error('[paypal webhook] PAYPAL_WEBHOOK_ID not set'); return res.status(503).end(); }
    try {
        const token = await paypalToken();
        const verify = await paypalApi('/v1/notifications/verify-webhook-signature', 'POST', token, {
            auth_algo:         req.headers['paypal-auth-algo'],
            cert_url:          req.headers['paypal-cert-url'],
            transmission_id:   req.headers['paypal-transmission-id'],
            transmission_sig:  req.headers['paypal-transmission-sig'],
            transmission_time: req.headers['paypal-transmission-time'],
            webhook_id:        webhookId,
            webhook_event:     req.body,
        });
        if (verify.verification_status !== 'SUCCESS') {
            console.error('[paypal webhook] signature verification failed');
            return res.status(400).end();
        }

        const event = req.body;
        if (event.event_type === 'PAYMENT.SALE.COMPLETED') {
            const sale = event.resource || {};
            if (sale.billing_agreement_id) await recordPaypalSubscriptionPayment(sale.billing_agreement_id, sale);
        } else if (['BILLING.SUBSCRIPTION.CANCELLED', 'BILLING.SUBSCRIPTION.SUSPENDED'].includes(event.event_type)) {
            await Payment.updateMany(
                { paypalSubscriptionId: event.resource?.id, status: 'pending' },
                { $set: { status: 'overdue', notes: 'Suscripción de PayPal cancelada/suspendida.' } }
            );
        }
        res.json({ received: true });
    } catch (e) {
        console.error('[paypal webhook] handler error', e);
        res.status(200).json({ received: true }); // 200 so PayPal doesn't hammer retries on our bugs
    }
});

// POST /api/stripe/checkout — create a Stripe Checkout Session or Invoice
// Body: { clientId, amount, periodLabel, dueDate, notes, type, planLabel, trialDays }
app.post('/api/stripe/checkout', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    if (!stripeReady(res)) return;
    try {
        const { clientId, amount, periodLabel, dueDate, notes, type, planLabel, trialDays } = req.body;
        if (!clientId || amount === undefined || !dueDate || !type) {
            return res.status(400).json({ message: 'Faltan campos requeridos.' });
        }
        // Same two gates as the manual-invoice route — this one actually moves
        // money, so it matters more here, not less.
        if (!mongoose.isValidObjectId(clientId)) return res.status(400).json({ message: 'Cliente inválido.' });
        if (!(await canTouchClient(req, clientId))) return res.status(403).json({ message: 'Forbidden' });

        const money = parseAmountUSD(amount);
        if (!money.ok) return res.status(400).json({ message: money.message });

        const client = await User.findById(clientId).select('name lastName email stripeCustomerId');
        if (!client) return res.status(404).json({ message: 'Cliente no encontrado.' });

        const trainer = await User.findById(req.user.id).select('name lastName');
        const amountCents = Math.round(money.amount * 100);
        const description = planLabel || periodLabel || `Entrenamiento — ${periodLabel}`;
        const trainerName = `${trainer.name} ${trainer.lastName || ''}`.trim();

        let stripePaymentLink = null;
        let stripeCheckoutSessionId = null;
        let stripeInvoiceId = null;
        let stripeSubscriptionId = null;

        // ── Stripe Invoice (send directly via Stripe) ────────────────────────
        if (type === 'stripe_invoice') {
            const customer = await getOrCreateStripeCustomer(client);
            await stripe.invoiceItems.create({
                customer: customer.id,
                amount:   amountCents,
                currency: 'usd',
                description,
            });
            const invoice = await stripe.invoices.create({
                customer:          customer.id,
                collection_method: 'send_invoice',
                days_until_due:    7,
                description:       `FitBySuarez — ${trainerName}`,
                metadata:          { trainerId: req.user.id, period: periodLabel || '' },
            });
            const finalizedInvoice = await stripe.invoices.finalizeInvoice(invoice.id);
            await stripe.invoices.sendInvoice(finalizedInvoice.id);
            stripeInvoiceId    = finalizedInvoice.id;
            stripePaymentLink  = finalizedInvoice.hosted_invoice_url;

        // ── Checkout Session (subscription / one-time / trial) ───────────────
        } else {
            const customer = await getOrCreateStripeCustomer(client);
            const isRecurring = type === 'subscription' || type === 'trial';
            const priceData = {
                currency:     'usd',
                unit_amount:  amountCents,
                product_data: { name: description, metadata: { trainerId: req.user.id } },
                ...(isRecurring ? { recurring: { interval: 'month' } } : {}),
            };

            const sessionParams = {
                customer:   customer.id,
                mode:       isRecurring ? 'subscription' : 'payment',
                line_items: [{ price_data: priceData, quantity: 1 }],
                success_url: `${process.env.APP_URL}?stripe=success&session_id={CHECKOUT_SESSION_ID}`,
                cancel_url:  `${process.env.APP_URL}?stripe=cancelled`,
                metadata:    { trainerId: req.user.id, clientId: clientId.toString(), period: periodLabel || '' },
            };

            if (type === 'trial' && trialDays > 0) {
                sessionParams.subscription_data = { trial_period_days: Number(trialDays) };
            }

            const session = await stripe.checkout.sessions.create(sessionParams);
            stripeCheckoutSessionId = session.id;
            stripePaymentLink       = session.url;
        }

        // ── Save Payment record to MongoDB ───────────────────────────────────
        const payment = new Payment({
            clientId:  clientId,
            trainerId: req.user.id,
            amount:    Number(amount),
            status:    'pending',
            method:    'stripe',
            periodLabel,
            dueDate,
            notes:     notes || '',
            type,
            planLabel: planLabel || '',
            trialDays: Number(trialDays) || 0,
            stripeCheckoutSessionId,
            stripeInvoiceId,
            stripeSubscriptionId,
            stripePaymentLink,
        });
        await payment.save();
        res.status(201).json({ payment, checkoutUrl: stripePaymentLink });
    } catch (e) {
        console.error('Stripe checkout error:', e);
        res.status(500).json({ message: e.message || 'Error creando sesión de Stripe.' });
    }
});

// POST /api/stripe/webhook — Stripe sends events here automatically
// Raw body required — registered BEFORE express.json() via middleware exclusion above
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
    const sig    = req.headers['stripe-signature'];
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!stripe || !secret) return res.status(503).send('Stripe webhook not configured.');

    let event;
    try {
        event = stripe.webhooks.constructEvent(req.body, sig, secret);
    } catch (err) {
        console.error('Stripe webhook signature error:', err.message);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    try {
        switch (event.type) {
            // ── Checkout completed (one-time or subscription first payment) ──
            case 'checkout.session.completed': {
                const session = event.data.object;
                // Self-serve signup → create the account + record payment, then stop.
                if (session.metadata?.signup === 'true') {
                    await provisionSelfSignupClient(session);
                    break;
                }
                const payment = await Payment.findOne({ stripeCheckoutSessionId: session.id });
                if (payment) {
                    payment.status = 'paid';
                    payment.paidDate = new Date().toISOString().split('T')[0];
                    if (session.subscription)  payment.stripeSubscriptionId  = session.subscription;
                    if (session.payment_intent) payment.stripePaymentIntentId = session.payment_intent;
                    await payment.save();
                }
                break;
            }
            // ── Recurring subscription invoice paid ──────────────────────────
            case 'invoice.paid': {
                const invoice = event.data.object;
                // ── Read the subscription id in a version-proof way ──────────
                // Stripe REMOVED `subscription` from the Invoice object in API
                // version 2025-03-31.basil, moving it to
                // `parent.subscription_details.subscription`. The version a
                // webhook sends is configured per-endpoint in the dashboard,
                // SEPARATELY from the `apiVersion` this file pins for outgoing
                // calls — so a new endpoint created with today's default would
                // send the new shape, `invoice.subscription` would be undefined,
                // and every renewal would fall out here. Month 1 still looked
                // fine (that arrives via checkout.session.completed), so the
                // failure would have been invisible until month 2 went missing
                // from Facturación while Stripe kept charging the card.
                //
                // Reading both shapes means the endpoint's API version cannot
                // break renewals, now or on Stripe's next major version.
                const subscriptionId = invoice.subscription
                    || invoice.parent?.subscription_details?.subscription
                    || null;
                if (!subscriptionId) break;
                // Stripe retries on timeout and can deliver the same event twice.
                // Without this, every redelivery after the first cycle wrote ANOTHER
                // Payment row for the same invoice — inflating revenue and showing
                // the client invoices that never existed. The PayPal path has always
                // deduped on paypalSaleId; this is the missing equivalent.
                if (invoice.id && await Payment.findOne({ stripeInvoiceId: invoice.id })) break;
                const existing = await Payment.findOne({ stripeSubscriptionId: subscriptionId });

                // ── First invoice, or a renewal? Ask Stripe, don't guess ─────
                // This used to be inferred from the existing row's status:
                // "not paid yet" meant cycle 1, "already paid" meant a renewal.
                // That inference is a COIN FLIP. On a new subscription Stripe
                // emits invoice.paid and checkout.session.completed within the
                // same second and does NOT guarantee their order — this very
                // signup delivered invoice.paid at 12:13:34 and checkout at
                // 12:13:35. Had they arrived the other way round, checkout would
                // have created the row as `status: 'paid'`, invoice.paid would
                // have read that as "already paid, so this must be a renewal",
                // and billed the client a second invoice for month 1.
                //
                // It never fired before only because `invoice.subscription` was
                // undefined on this API version, so the handler bailed above —
                // fixing THAT would have unmasked THIS on roughly half of new
                // signups. `billing_reason` states the answer outright.
                const isFirstCycle = invoice.billing_reason === 'subscription_create';

                if (isFirstCycle) {
                    // checkout.session.completed owns creating this row. If it has
                    // already landed, mark it paid and stamp the invoice id so a
                    // redelivery is recognised. If it has not, do nothing — it is
                    // about to create the row itself, already paid.
                    if (existing) {
                        if (existing.status !== 'paid') {
                            existing.status   = 'paid';
                            existing.paidDate = new Date().toISOString().split('T')[0];
                        }
                        if (invoice.id) existing.stripeInvoiceId = invoice.id;
                        await existing.save();
                    }
                    break;
                }

                // Renewal (month 2 onward). The cycle-1 row is where client and
                // trainer come from, so without it there is nothing to attach to.
                if (!existing) break;

                const periodEnd   = new Date(invoice.period_end * 1000).toISOString().split('T')[0];
                const periodStart = new Date(invoice.period_start * 1000);
                const months = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
                const periodLabel = `${months[periodStart.getMonth()]} ${periodStart.getFullYear()}`;

                // ── Last line of defence: one invoice per subscription, per period ──
                // The guards above are specific — they know about redelivered events
                // and about Stripe's `billing_reason`. This one knows nothing and
                // asks only: does this client already have an invoice for this month
                // on this subscription? If yes, whatever produced this second one is
                // a bug, and the right move is to record nothing and say so in the
                // logs. A phantom invoice in a client's history costs trust; a line
                // in the server log costs nothing.
                const samePeriod = await Payment.findOne({
                    stripeSubscriptionId: subscriptionId, periodLabel,
                });
                if (samePeriod) {
                    console.warn('[stripe] invoice.paid for an already-recorded period — ignored.',
                        { subscriptionId, periodLabel, invoiceId: invoice.id, existingPaymentId: String(samePeriod._id) });
                    break;
                }

                await new Payment({
                    clientId:            existing.clientId,
                    trainerId:           existing.trainerId,
                    amount:              invoice.amount_paid / 100,
                    status:              'paid',
                    method:              'stripe',
                    paidDate:            new Date().toISOString().split('T')[0],
                    dueDate:             periodEnd,
                    periodLabel,
                    type:                'subscription',
                    planLabel:           existing.planLabel,
                    stripeSubscriptionId: subscriptionId,
                    stripeInvoiceId:     invoice.id,
                    stripePaymentLink:   invoice.hosted_invoice_url,
                }).save();
                break;
            }
            // ── Subscription cancelled ───────────────────────────────────────
            case 'customer.subscription.deleted': {
                const sub = event.data.object;
                await Payment.updateMany(
                    { stripeSubscriptionId: sub.id, status: 'pending' },
                    { $set: { status: 'overdue', notes: 'Suscripción cancelada en Stripe.' } }
                );
                break;
            }
        }
    } catch (e) {
        // MUST be a 5xx. Returning 200 here tells Stripe the event was handled and
        // it never redelivers — so a transient failure (Mongo blip, email service
        // down, duplicate key) leaves a PAYING customer with no account, no payment
        // record and no alert, indistinguishable from success in the logs.
        // A 500 puts the event back on Stripe's retry schedule, which is exactly
        // what that schedule is for.
        console.error('Stripe webhook handler error:', event.type, e);
        return res.status(500).json({ error: 'handler failed', type: event.type });
    }
    res.json({ received: true });
});

// POST /api/stripe/portal — open Stripe Billing Portal for a client
app.post('/api/stripe/portal', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    if (!stripeReady(res)) return;
    try {
        const { clientId } = req.body;
        const client = await User.findById(clientId).select('stripeCustomerId name');
        if (!client?.stripeCustomerId) return res.status(404).json({ message: 'Este cliente no tiene cuenta en Stripe aún.' });
        const session = await stripe.billingPortal.sessions.create({
            customer:   client.stripeCustomerId,
            return_url: process.env.APP_URL,
        });
        res.json({ portalUrl: session.url });
    } catch (e) {
        console.error('Stripe portal error:', e);
        res.status(500).json({ message: e.message || 'Error abriendo el portal de Stripe.' });
    }
});

// POST /api/stripe/subscription/cancel — cancel subscription at period end
app.post('/api/stripe/subscription/cancel', authenticateToken, authorizeRoles('trainer', 'admin', 'superadmin'), async (req, res) => {
    if (!stripeReady(res)) return;
    try {
        const { paymentId } = req.body;
        const payment = await Payment.findOne({ _id: paymentId, trainerId: req.user.id });
        if (!payment?.stripeSubscriptionId) return res.status(404).json({ message: 'No hay suscripción de Stripe para cancelar.' });
        await stripe.subscriptions.update(payment.stripeSubscriptionId, { cancel_at_period_end: true });
        payment.notes = (payment.notes ? payment.notes + ' | ' : '') + 'Cancelación solicitada — termina al final del período.';
        await payment.save();
        res.json({ message: 'Suscripción programada para cancelar al final del período.' });
    } catch (e) {
        console.error('Stripe cancel error:', e);
        res.status(500).json({ message: e.message || 'Error cancelando la suscripción.' });
    }
});

// ==========================================================================
// --- BLOG ROUTES (must be before the catch-all GET * below) ---
// ==========================================================================

// Accepts "2026-05-25" from a date input, or a full ISO string. Anything
// unparseable returns null so the caller falls back to its default rather than
// writing an Invalid Date into the document.
const parseDateInput = (v) => {
    if (!v) return null;
    // A bare YYYY-MM-DD parses as UTC midnight, which displays as the PREVIOUS day
    // anywhere west of Greenwich — including Puerto Rico. Pin it to local noon so
    // the date a trainer picks is the date every reader sees.
    const d = /^\d{4}-\d{2}-\d{2}$/.test(String(v).trim())
        ? new Date(`${String(v).trim()}T12:00:00`)
        : new Date(v);
    return isNaN(d.getTime()) ? null : d;
};

// GET /api/blog — public: all published posts (newest first)
app.get('/api/blog', async (req, res) => {
    try {
        const posts = await BlogPost.find({ published: true })
            .sort({ publishedAt: -1 })
            .select('title slug category excerpt content publishedAt updatedAt');
        res.json(posts);
    } catch (e) { res.status(500).json({ message: e.message }); }
});

// GET /api/blog/all — SUPERADMIN only: all posts including drafts.
// The blog is the brand's own voice, so authoring is not a trainer capability:
// every write route below is gated on isSuperadmin (read from the DB by
// requireSuperadmin, so a stale JWT claim cannot grant it).
app.get('/api/blog/all', authenticateToken, requireSuperadmin, async (req, res) => {
    try {
        const posts = await BlogPost.find().sort({ createdAt: -1 });
        res.json(posts);
    } catch (e) { res.status(500).json({ message: e.message }); }
});

// GET /api/blog/:slug — public: single full post
app.get('/api/blog/:slug', async (req, res) => {
    try {
        const post = await BlogPost.findOne({ slug: req.params.slug, published: true });
        if (!post) return res.status(404).json({ message: 'Post no encontrado.' });
        res.json(post);
    } catch (e) { res.status(500).json({ message: e.message }); }
});

// POST /api/blog/cover — SUPERADMIN only: upload a post cover image.
// Mirrors the profile-picture route (same Cloudinary helper and multer instance),
// but stores a wide 16:9 crop suited to a card header. Returns the URL for the
// caller to save on the post — kept separate from create/update so a cover can be
// swapped without re-submitting the whole post.
app.post('/api/blog/cover', authenticateToken, requireSuperadmin, coverUpload.single('photo'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ message: 'No se recibió ninguna imagen.' });
        const result = await uploadToCloudinary(req.file.buffer, {
            folder: 'fitbysuarez/blog-covers',
            // Random id, not deterministic: a post can change its cover, and old
            // posts must keep the image they were published with.
            // format:'jpg' normalises HEIC/HEIF/AVIF (what an iPhone hands over by
            // default) into something every browser can display.
            format: 'jpg',
            // 'limit' only downscales oversized images and never changes the aspect
            // ratio. We used to crop to 1200x675 here, which threw away everything
            // outside a centre 16:9 box — leaving the author nothing to reposition.
            // Framing is a display-time concern now (coverPos / coverZoom), so the
            // stored image keeps its full composition.
            transformation: [{ quality: 'auto', width: 2000, crop: 'limit' }],
        });
        res.json({ coverImage: result.secure_url });
    } catch (e) {
        // Log the whole error — Cloudinary puts the actionable part (unsupported
        // format, quota, bad credentials) in fields other than `message`.
        console.error('Error uploading blog cover:', e);
        res.status(500).json({ message: e?.message || 'Error subiendo la imagen.' });
    }
});

// POST /api/blog — SUPERADMIN only: create post
app.post('/api/blog', authenticateToken, requireSuperadmin, async (req, res) => {
    try {
        const { title, category, excerpt, content, published, coverImage, coverPos, coverZoom, publishedAt } = req.body;
        const slug = title.toLowerCase()
            .normalize('NFD').replace(/[̀-ͯ]/g, '')
            .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const uniqueSlug = `${slug}-${Date.now()}`;
        const post = new BlogPost({
            title, slug: uniqueSlug, category: category || 'General',
            excerpt: excerpt || content.slice(0, 160).replace(/\n/g, ' '),
            content, published: !!published,
            coverImage: coverImage || '',
            coverPos:  coverPos  || '50% 50%',
            coverZoom: Number(coverZoom) || 1,
            // An explicit date wins — lets a back-dated import or a correction keep
            // its real publication date instead of "whenever it was typed in".
            publishedAt: published ? (parseDateInput(publishedAt) || new Date()) : null,
        });
        await post.save();
        res.status(201).json(post);
    } catch (e) { res.status(500).json({ message: e.message }); }
});

// PATCH /api/blog/:id — SUPERADMIN only: update post
app.patch('/api/blog/:id', authenticateToken, requireSuperadmin, async (req, res) => {
    try {
        const { title, category, excerpt, content, published, coverImage, coverPos, coverZoom, publishedAt } = req.body;
        const existing = await BlogPost.findById(req.params.id);
        if (!existing) return res.status(404).json({ message: 'Post no encontrado.' });

        const update = { title, category, content, published: !!published };

        // Did the READER-FACING text actually change? Cover framing, category and
        // publish-toggle edits are not a revision and must not flag the article as
        // updated on the public site.
        const contentChanged =
            (title   !== undefined && title   !== existing.title) ||
            (content !== undefined && content !== existing.content) ||
            (excerpt !== undefined && excerpt !== existing.excerpt);
        if (contentChanged) update.contentUpdatedAt = new Date();
        // Only touch the cover when the caller sends the field, so an edit that
        // omits it doesn't silently wipe an existing image.
        if (coverImage !== undefined) update.coverImage = coverImage;
        if (coverPos   !== undefined) update.coverPos  = coverPos || '50% 50%';
        if (coverZoom  !== undefined) update.coverZoom = Math.min(3, Math.max(0.3, Number(coverZoom) || 1));
        if (excerpt !== undefined) update.excerpt = excerpt;
        else if (content) update.excerpt = content.slice(0, 160).replace(/\n/g, ' ');
        // Publication date:
        //  - an explicit date from the editor always wins (corrections, back-dating)
        //  - otherwise stamp it only the FIRST time the post goes live
        //  - an ordinary edit never touches it
        const explicitDate = parseDateInput(publishedAt);
        if (explicitDate) update.publishedAt = explicitDate;
        else if (published && !existing.publishedAt) update.publishedAt = new Date();

        const post = await BlogPost.findByIdAndUpdate(req.params.id, { $set: update }, { new: true });
        res.json(post);
    } catch (e) { res.status(500).json({ message: e.message }); }
});

// DELETE /api/blog/:id — SUPERADMIN only
app.delete('/api/blog/:id', authenticateToken, requireSuperadmin, async (req, res) => {
    try {
        await BlogPost.findByIdAndDelete(req.params.id);
        res.json({ message: 'Post eliminado.' });
    } catch (e) { res.status(500).json({ message: e.message }); }
});

// ==========================================================================
// --- FALLBACK (must stay last — serves index.html for all unmatched GETs) ---
// ==========================================================================
app.get('*', (req, res) => { res.sendFile(path.join(__dirname, 'public', 'index.html')); });

// ==========================================================================
// --- ERROR HANDLER (must be registered after every route) ---
// ==========================================================================
// Without this, a rejection thrown by middleware — multer's size limit and file
// filter above all — fell through to Express's default handler, which replies
// with an HTML error page. Every uploader in the app does `res.json()` on the
// response, so that HTML parsed as nothing and the user saw a generic "no se
// pudo subir" with no hint that their file was simply too big. Always answer an
// /api request with JSON.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
    const isApi = req.path.startsWith('/api/');
    let status = err.status || 500;
    let message = 'Error del servidor.';

    if (err instanceof multer.MulterError) {
        status = 400;
        message = err.code === 'LIMIT_FILE_SIZE'
            ? 'La imagen es demasiado grande. El máximo es 25 MB para portadas y 10 MB para fotos.'
            : `Error al subir el archivo (${err.code}).`;
    } else if (err?.message) {
        // fileFilter rejections arrive as a plain Error carrying our own Spanish text.
        status = err.status || 400;
        message = err.message;
    }

    console.error(`[${req.method} ${req.path}]`, err);
    if (isApi) return res.status(status).json({ message });
    res.status(status).send(message);
});

const PORT = process.env.PORT || 3000;

// Live sessions need a raw http.Server to attach the WebSocket 'upgrade' listener
// to. app.listen() creates one internally and never hands it back, so we create it
// ourselves and let Express be its request handler — behaviour is identical.
const server = http.createServer(app);
// Dependencies are INJECTED rather than imported by signaling.js. server.js already
// imports signaling.js, so signaling.js importing back would be a circular import —
// and with ESM hoisting the model would still be undefined at evaluation time.
// Passing them in is explicit, avoids the cycle, and makes signaling.js testable
// with fakes (no database needed to exercise the authorization logic).
// When live sessions are off the signaling server is not attached AT ALL, which is
// stronger than attaching it and rejecting inside: no `upgrade` listener, no
// heartbeat interval, no peer registry. Node closes any WebSocket upgrade on a
// server that is not listening for one, so /rtc simply does not exist.
if (LIVE_SESSIONS_ENABLED) {
    attachSignaling(server, { CallSession, resolveCallTarget, createNotification });   // must run BEFORE listen()
} else {
    console.log('Live sessions are OFF (set LIVE_SESSIONS_ENABLED=true to enable) — signaling not attached.');
}
// SYNC_INDEXES is a one-off maintenance run, not a server boot: it must not bind a
// port, because the real app is usually already holding it when you go to run this.
if (SYNC_MODE) {
    console.log(`SYNC_INDEXES=${SYNC_MODE} — maintenance run, not starting the HTTP listener.`);
} else {
    server.listen(PORT, () => { console.log(`Server running on http://localhost:${PORT}`); });
}
