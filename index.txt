'use strict';

// ============================================================
//  DISBOARD AUTO BUMPER v2.3
//  - Fino a 10 server, ognuno con 1-2 account dedicati
//  - Gli account che non sono nel server entrano con l'invito
//  - Il bump conta SOLO se Disboard conferma
//  - Se un account muore, l'altro lo sostituisce
//  - Stato salvato su file (resume dopo un redeploy)
//  - Un lock per canale e uno globale per i join
//  - Coerenza invito/canale: subito se verificabile, al primo join se no
//
//  Variabili per il server n (n = 1..10):
//    CHANNEL_ID_n   canale dove bumpare
//    TOKEN_n        token account principale
//    TOKEN_n_B      token account di riserva (opzionale)
//    INVITE_n       invito per far entrare gli account
// ============================================================

const { Client } = require('discord.js-selfbot-v13');
const fs   = require('fs');
const path = require('path');

// Il .env va letto prima di qualunque costante: STATE_FILE e T_* ci dipendono.
loadEnv();

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

// ─── CONFIG ───
const MAX_SERVERS       = 10;
const DISBOARD_ID       = '302050872383242240';

// Disboard impone 2h per server: si riparte solo dopo, con jitter.
const BUMP_INTERVAL_MS  = num(process.env.T_INTERVAL_MS, 2 * 60 * 60 * 1000);
// Distanza minima tra due bump consecutivi (anche su server diversi).
const STAGGER_MS        = 5 * 60 * 1000;
const JITTER_MAX_MS     = 3 * 60 * 1000;

// Backoff sugli errori transitori.
const RETRY_BASE_MS     = 30 * 1000;
const RETRY_MAX_MS      = 60 * 60 * 1000;

// Attesa massima della risposta di Disboard dopo l'invio.
const DISBOARD_WAIT_MS  = num(process.env.T_WAIT_MS, 60 * 1000);

// Dopo N "Unknown command" l'account viene dato per compromesso.
const UNKNOWN_CMD_LIMIT = 8;

// Durata di un blocco account/server (permessi mancanti ecc.).
const BLOCK_MS          = 6 * 60 * 60 * 1000;

// Pausa minima tra due join, anche su server diversi.
const JOIN_SPACING_MS        = num(process.env.T_JOIN_SPACING_MS, 90 * 1000);
// Captcha: l'account riposa prima di riprovare.
const JOIN_CAPTCHA_BLOCK_MS  = 45 * 60 * 1000;
// Tetto server o telefono non verificato: inutile insistere.
const JOIN_LIMIT_BLOCK_MS    = 24 * 60 * 60 * 1000;

// Tipi di canale accettati: GUILD_TEXT, GUILD_ANNOUNCEMENT.
const TEXT_CHANNELS     = new Set([0, 5]);

const LOGIN_RETRIES     = 3;
const CMD_CACHE_MS      = 12 * 60 * 60 * 1000;
const CMD_CACHE_MAX     = 50;

const STATE_FILE        = path.join(__dirname, process.env.STATE_FILE || 'bump_state.json');
const STATE_VERSION     = 3;

// Modificabili (i test li accorciano)
const TIMING = {
    tickMs:           num(process.env.T_TICK_MS, 15 * 1000),
    readyWaitMs:      num(process.env.T_READY_MS, 30 * 1000),
    joinDelayBaseMs:  num(process.env.T_JOIN_BASE_MS, 20 * 1000),
    joinDelayStepMs:  num(process.env.T_JOIN_STEP_MS, 25 * 1000),
    joinDelayMaxMs:   num(process.env.T_JOIN_MAX_MS, 180 * 1000),
    afterJoinMs:      num(process.env.T_AFTER_JOIN_MS, 8000),
    shutdownMs:       num(process.env.T_SHUTDOWN_MS, 5000),
};
// ───

// ─── UTILITIES ───
function log(level, label, msg) {
    const time  = new Date().toISOString();
    const icons = { INFO: '·', OK: '✓', WARN: '!', ERROR: '✗', BUMP: '→', JOIN: '+', COOLDOWN: '⏳' };
    console.log(`[${time}] ${icons[level] || '·'} [${label}] ${msg}`);
}

function describe(e) {
    return String(e?.message || e || 'errore sconosciuto');
}

const randInt  = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const sleep    = (ms) => new Promise(r => setTimeout(r, ms));
const formatAt = (ts) => new Date(ts).toLocaleString('it-IT');

function formatTime(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    return [h && `${h}h`, m && `${m}m`, (!h && r) && `${r}s`].filter(Boolean).join(' ') || '0s';
}

// Toglie spazi e virgolette: capita di incollare i valori con le virgolette.
function cleanEnv(v) {
    if (v == null) return '';
    return String(v).trim().replace(/^["'`]+|["'`]+$/g, '').trim();
}

// Accetta "abc123", "discord.gg/abc123", "https://discord.com/invite/abc123?event=1".
// Ancorata a inizio e fine: niente match parziali su input sporchi.
function parseInvite(v) {
    const s = cleanEnv(v);
    if (!s) return '';
    const full = s.match(/^(?:https?:\/\/)?(?:www\.)?(?:discord\.gg|discord(?:app)?\.com\/invite)\/([A-Za-z0-9-]{2,32})\/?(?:\?.*)?$/i);
    if (full) return full[1];
    const bare = s.match(/^([A-Za-z0-9-]{2,32})$/);
    return bare ? bare[1] : '';
}

function describeApiError(e) {
    const status = e?.httpStatus || e?.status || e?.statusCode;
    const code   = e?.code;
    let body;
    try { body = typeof e?.body === 'object' ? JSON.stringify(e.body) : e?.body; }
    catch (_) { body = '[body non serializzabile]'; }
    return [describe(e), status && `http=${status}`, code && `code=${code}`, body && `body=${body}`]
        .filter(Boolean).join(' ');
}

const is401 = (s) => /\b401\b|unauthorized|invalid token|token.*invalid/i.test(String(s));

// Carica .env accanto al file senza sovrascrivere l'ambiente già popolato.
function loadEnv() {
    try {
        const file = path.join(__dirname, process.env.ENV_FILE || '.env');
        if (!fs.existsSync(file)) return;
        for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
            const t = line.trim();
            if (!t || t.startsWith('#')) continue;
            const i = t.indexOf('=');
            if (i < 1) continue;
            const k = t.slice(0, i).trim();
            if (process.env[k] != null) continue;
            process.env[k] = cleanEnv(t.slice(i + 1));
        }
    } catch (e) {
        log('WARN', 'ENV', `Lettura .env fallita: ${describe(e)}`);
    }
}
// ───

// ─── CONFIGURAZIONE SERVER / ACCOUNT ───
// Un account = un token. Lo stesso token su più server resta un account solo.
function buildServers(env = process.env) {
    const accounts = new Map();
    const servers  = [];
    const warnings = [];

    for (let n = 1; n <= MAX_SERVERS; n++) {
        const channelId = cleanEnv(env[`CHANNEL_ID_${n}`]);
        const tokens = [['', cleanEnv(env[`TOKEN_${n}`])], ['_B', cleanEnv(env[`TOKEN_${n}_B`])]]
            .filter(([, t]) => t);

        if (!channelId && tokens.length === 0) continue;
        if (!channelId) {
            warnings.push(`Server ${n}: TOKEN presente ma CHANNEL_ID_${n} mancante, salto.`);
            continue;
        }
        if (!/^\d{17,20}$/.test(channelId)) {
            warnings.push(`Server ${n}: CHANNEL_ID_${n} non sembra un id valido (${channelId}), salto.`);
            continue;
        }
        if (tokens.length === 0) {
            warnings.push(`Server ${n}: CHANNEL_ID_${n} impostato ma nessun TOKEN, salto.`);
            continue;
        }

        const rawInvite = env[`INVITE_${n}`];
        const invite    = parseInvite(rawInvite);
        if (rawInvite && !invite) warnings.push(`Server ${n}: INVITE_${n} non valido ("${cleanEnv(rawInvite)}").`);

        const accs = [];
        const seen = new Set();
        for (const [slot, token] of tokens) {
            if (seen.has(token)) {
                warnings.push(`TOKEN_${n}${slot} è uguale a un token già usato sul server ${n}, salto il duplicato.`);
                continue;
            }
            seen.add(token);
            if (!accounts.has(token)) {
                accounts.set(token, {
                    label: `TOKEN_${n}${slot}`,
                    token,
                    id: null,
                    client: null,
                    ready: false,
                    disabled: false,
                    reason: null,
                });
            }
            accs.push(accounts.get(token));
        }

        servers.push({
            n,
            label: `#${n}`,
            channelId,
            guildId: null,
            inviteGuildId: null,
            invite,
            accounts: accs,
            blocked: new Map(),      // label -> { reason, until }
            unknownCmd: new Map(),   // label -> conteggio
            nextBumpAt: Date.now() + (n - 1) * STAGGER_MS,
            rotation: 0,
            bumps: 0,
            fails: 0,
            running: false,
            pendingVerify: false,
            disabled: false,
            reason: null,
        });
    }

    return { servers, accounts: [...accounts.values()], warnings };
}

let SERVERS  = [];
let ACCOUNTS = [];
let stopping = false;

const channelLocks = new Set();

let joinChain  = Promise.resolve();
let lastJoinAt = 0;

function withJoinLock(fn) {
    const run = joinChain.then(fn, fn);
    joinChain = run.catch(() => {});
    return run;
}

function isBlocked(server, acc) {
    const b = server.blocked.get(acc.label);
    if (!b) return false;
    if (b.until <= Date.now()) { server.blocked.delete(acc.label); return false; }
    return true;
}

const usable = (server) => server.disabled
    ? []
    : server.accounts.filter(a => !a.disabled && !isBlocked(server, a));

// Ruota sugli account: non si insiste sempre sullo stesso.
function nextAccount(server) {
    const list = server.accounts;
    for (let i = 0; i < list.length; i++) {
        const idx = (server.rotation + i) % list.length;
        const acc = list[idx];
        if (acc.disabled || isBlocked(server, acc)) continue;
        server.rotation = (idx + 1) % list.length;
        return acc;
    }
    return null;
}

function disableAccount(acc, reason) {
    if (acc.disabled) return;
    acc.disabled = true;
    acc.reason   = reason;
    acc.ready    = false;
    try { acc.client?.destroy(); } catch (_) { /* ignora */ }
    acc.client = null;
    log('ERROR', acc.label, `Account disattivato: ${reason}`);
}

function blockAccount(server, acc, reason, ms = BLOCK_MS) {
    const until = Date.now() + ms;
    server.blocked.set(acc.label, { reason, until });
    log('ERROR', server.label, `${acc.label} bloccato su questo server: ${reason} (fino a ${formatAt(until)})`);
}
// ───

// ─── STATO PERSISTENTE ───
function loadState() {
    try {
        if (fs.existsSync(STATE_FILE)) {
            const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
            if (s && s.version === STATE_VERSION) return s;
            log('WARN', 'STATE', 'Versione stato non compatibile, riparto pulito.');
        }
    } catch (e) {
        log('WARN', 'STATE', `Stato illeggibile (${describe(e)}), riparto pulito.`);
    }
    return { version: STATE_VERSION, servers: {} };
}

function saveState() {
    const state = { version: STATE_VERSION, savedAt: Date.now(), servers: {} };
    for (const s of SERVERS) {
        state.servers[s.n] = {
            nextBumpAt: s.nextBumpAt,
            rotation:   s.rotation,
            bumps:      s.bumps,
            blocked:    Object.fromEntries(s.blocked),
            disabled:   s.accounts.filter(a => a.disabled).map(a => ({ label: a.label, reason: a.reason })),
        };
    }
    try {
        const tmp = `${STATE_FILE}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
        fs.renameSync(tmp, STATE_FILE);
    } catch (e) {
        log('WARN', 'STATE', `Salvataggio fallito: ${describe(e)}`);
    }
}

function restoreState() {
    const st = loadState();
    for (const s of SERVERS) {
        const saved = st.servers[s.n];
        if (!saved) continue;
        s.rotation = Number(saved.rotation) || 0;
        s.bumps    = Number(saved.bumps) || 0;
        const nb   = Number(saved.nextBumpAt) || 0;
        if (nb > Date.now()) s.nextBumpAt = nb;
        for (const [label, b] of Object.entries(saved.blocked || {})) {
            if (b?.until > Date.now()) s.blocked.set(label, b);
        }
        for (const d of saved.disabled || []) {
            const acc = s.accounts.find(a => a.label === d.label);
            if (acc) { acc.disabled = true; acc.reason = d.reason || 'stato precedente'; }
        }
    }
}
// ───
// ─── LOGIN ───
async function loginAccount(acc) {
    if (acc.ready && acc.client?.readyAt) return true;

    for (let attempt = 1; attempt <= LOGIN_RETRIES; attempt++) {
        // Client nuovo a ogni tentativo: dopo un login fallito l'istanza resta sporca.
        const client = new Client({ checkUpdate: false });
        acc.client = client;

        client.on('ready', () => {
            acc.ready = true;
            acc.id = client.user?.id || null;
            log('OK', acc.label, `Connesso come ${client.user?.tag || acc.id}.`);
        });
        client.on('error', (e) => log('WARN', acc.label, `Errore client: ${describe(e)}`));
        client.on('warn', (m) => log('WARN', acc.label, String(m)));
        client.on('invalidated', () => {
            acc.ready = false;
            try { client.destroy(); } catch (_) { /* ignora */ }
            if (acc.client === client) acc.client = null;
            log('WARN', acc.label, 'Sessione invalidata, verrà rinnovata al prossimo uso.');
        });

        try {
            log('INFO', acc.label, `Login (tentativo ${attempt}/${LOGIN_RETRIES})...`);
            await client.login(acc.token);

            const deadline = Date.now() + TIMING.readyWaitMs;
            while (!client.readyAt && Date.now() < deadline) await sleep(500);
            if (!client.readyAt) throw new Error('client non pronto entro il timeout');

            acc.disabled = false;
            acc.reason   = null;
            return true;
        } catch (e) {
            const m = describeApiError(e);
            try { client.destroy(); } catch (_) { /* ignora */ }
            if (acc.client === client) acc.client = null;
            acc.ready = false;
            log('WARN', acc.label, `Login fallito: ${m}`);
            if (is401(m) && attempt >= 2) break;
            if (attempt < LOGIN_RETRIES) await sleep(5000 * attempt);
        }
    }

    disableAccount(acc, 'login impossibile');
    return false;
}
// ───

// ─── ENTRARE NEL SERVER CON L'INVITO ───
// true = dentro, false = fuori, null = non determinabile
async function checkMember(acc, server) {
    const c = acc.client;
    if (!c) return null;
    if (c.channels.cache.has(server.channelId)) return true;

    for (let i = 0; i < 3; i++) {
        try {
            const ch = await c.channels.fetch(server.channelId);
            return !!ch;
        } catch (e) {
            const m = describeApiError(e);
            if (is401(m)) throw e;
            if (/Unknown Channel|Unknown Guild|\b10003\b|\b10004\b/i.test(m)) return false;
            if (i === 2) return null;
            await sleep(3000);
        }
    }
    return null;
}

function explainJoinError(e) {
    const m = describeApiError(e);
    if (is401(m)) return { reason: m, tokenDead: true };
    if (/captcha/i.test(m)) return { reason: 'captcha richiesto', captcha: true, blockMs: JOIN_CAPTCHA_BLOCK_MS };
    if (/Unknown Invite|\b10006\b|invite is invalid/i.test(m)) return { reason: 'invito non valido' };
    if (/maximum number of guilds|\b30001\b/i.test(m)) return { reason: 'tetto server raggiunto', blockMs: JOIN_LIMIT_BLOCK_MS };
    if (/phone|verify your account/i.test(m)) return { reason: 'verifica telefono richiesta', blockMs: JOIN_LIMIT_BLOCK_MS };
    if (/banned|ban/i.test(m)) return { reason: 'account bannato dal server' };
    if (/already a member|already in/i.test(m)) return { reason: 'già membro', already: true };
    if (/acceptInvite is not a function/i.test(m)) return { reason: 'acceptInvite assente nel client' };
    return { reason: m };
}

// Legge l'invito senza consumarlo: scadenza, usi, guild, già membro.
async function validateInvite(client, code) {
    try {
        const data = await client.api.invites[code].get({ query: { with_counts: true, with_expiration: true } });
        if (!data?.guild) return { ok: false, reason: 'invito non valido' };
        if (data.expires_at && new Date(data.expires_at).getTime() <= Date.now()) return { ok: false, reason: 'invito scaduto' };
        if (data.max_uses && data.uses >= data.max_uses) return { ok: false, reason: 'invito esaurito' };
        if (client.guilds.cache.has(data.guild.id)) return { ok: true, already: true };
        return { ok: true, guildName: data.guild.name };
    } catch (e) {
        const m = describeApiError(e);
        if (is401(m)) return { ok: false, reason: 'token non valido', tokenDead: true };
        if (/\b404\b|\b10006\b|Unknown Invite/i.test(m)) return { ok: false, reason: 'invito inesistente' };
        return { ok: false, reason: `verifica invito fallita: ${m}` };
    }
}

// Controlla che l'account sia nel server, altrimenti prova a entrare.
async function ensureMember(server, acc) {
    let state;
    try {
        state = await checkMember(acc, server);
    } catch (e) {
        const x = explainJoinError(e);
        if (x.tokenDead) disableAccount(acc, x.reason);
        else log('WARN', acc.label, `Controllo canale fallito: ${x.reason}`);
        return false;
    }
    if (state === true) return true;

    if (!server.invite) {
        blockAccount(server, acc, 'non nel server e INVITE mancante');
        return false;
    }
    if (typeof acc.client?.acceptInvite !== 'function') {
        blockAccount(server, acc, 'acceptInvite non disponibile nel client');
        return false;
    }

    // Un join alla volta in tutto il processo.
    return withJoinLock(async () => {
        let again = null;
        try { again = await checkMember(acc, server); } catch (_) { /* ignora */ }
        if (again === true) return true;

        const check = await validateInvite(acc.client, server.invite);
        if (check.tokenDead) { disableAccount(acc, check.reason); return false; }
        if (!check.ok) { blockAccount(server, acc, check.reason, 2 * 60 * 60 * 1000); return false; }
        if (check.already) {
            log('OK', acc.label, `Già dentro ${server.label}.`);
            return verifyAfterJoin(server, acc);
        }

        const idx  = Math.max(0, server.accounts.indexOf(acc));
        const wait = Math.min(TIMING.joinDelayBaseMs + idx * TIMING.joinDelayStepMs, TIMING.joinDelayMaxMs)
            + randInt(0, 15_000);
        log('JOIN', acc.label, `Entro in ${server.label} (${check.guildName}) tra ${formatTime(wait)}...`);
        await sleep(wait);

        // Distanza minima dagli altri join, poi l'invito viene ricontrollato.
        const sinceLast = Date.now() - lastJoinAt;
        if (sinceLast < JOIN_SPACING_MS) await sleep(JOIN_SPACING_MS - sinceLast + randInt(0, 20_000));

        const still = await validateInvite(acc.client, server.invite);
        if (!still.ok) { blockAccount(server, acc, still.reason, 2 * 60 * 60 * 1000); return false; }

        lastJoinAt = Date.now();
        try {
            await acc.client.acceptInvite(server.invite);
        } catch (e) {
            const x = explainJoinError(e);
            if (x.tokenDead) { disableAccount(acc, x.reason); return false; }
            if (x.already) {
                log('OK', acc.label, `Già dentro ${server.label}.`);
                return verifyAfterJoin(server, acc);
            }
            blockAccount(server, acc, `join fallito: ${x.reason}`, x.blockMs || BLOCK_MS);
            return false;
        }

        // Verifica progressiva: la cache del client non è calda appena entrato.
        for (let i = 0; i < 6; i++) {
            await sleep(TIMING.afterJoinMs * (i + 1));
            let now = null;
            try { now = await checkMember(acc, server); } catch (_) { /* ignora */ }
            if (now === true) {
                if (!(await verifyAfterJoin(server, acc))) return false;
                log('OK', acc.label, `Entrato in ${server.label}.`);
                return true;
            }
            if (now === false && i >= 3) break;
        }

        blockAccount(server, acc, 'join eseguito ma canale non accessibile', 2 * 60 * 60 * 1000);
        return false;
    }).catch((e) => {
        log('ERROR', server.label, `Join in errore: ${describeApiError(e)}`);
        return false;
    });
}
// ───

// ─── ANALISI RISPOSTA DISBOARD ───
function parseDurationMs(text) {
    let ms = 0, found = false;
    const h = text.match(/(\d+)\s*(?:ore|ora|hours?|hrs?|h)\b/i);
    const m = text.match(/(\d+)\s*(?:minuti|minuto|minutes?|mins?|m)\b/i);
    const s = text.match(/(\d+)\s*(?:secondi|secondo|seconds?|secs?|s)\b/i);
    if (h) { ms += parseInt(h[1], 10) * 3600_000; found = true; }
    if (m) { ms += parseInt(m[1], 10) * 60_000;   found = true; }
    if (s) { ms += parseInt(s[1], 10) * 1000;     found = true; }
    return found ? ms : null;
}

// Il successo va testato PRIMA: "Bump done! ... can be bumped again in 2 hours"
// contiene anche la parola del cooldown.
const SUCCESS_WORDS  = /(bump done|bump effettuato|successfully bumped|server bumped|👍|thumbsup)/;
const COOLDOWN_ONLY  = /(please wait|wait another|cooldown|aspetta|attendi|devi aspettare|puoi bumpare|can be bumped again|already bumped)/;

// { type: 'empty' | 'success' | 'cooldown' | 'down' | 'unknown', ms?, text? }
function classifyDisboard(rawText) {
    const t = (rawText || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (!t) return { type: 'empty' };
    if (SUCCESS_WORDS.test(t)) return { type: 'success' };
    if (COOLDOWN_ONLY.test(t)) return { type: 'cooldown', ms: parseDurationMs(t) };
    const dur = parseDurationMs(t);
    if (dur) return { type: 'cooldown', ms: dur };
    if (/\b(down|error|errore|broken|manutenzione)\b/.test(t)) return { type: 'down', text: t.slice(0, 160) };
    return { type: 'unknown', text: t.slice(0, 160) };
}

function extractText(message) {
    const parts = [message.content || ''];
    for (const e of message.embeds || []) {
        parts.push(e.title, e.description, e.footer?.text);
        for (const f of e.fields || []) parts.push(f.name, f.value);
    }
    return parts.filter(Boolean).join(' ');
}

// Aspetta la risposta di Disboard nel canale. Disboard prima risponde "thinking..."
// e poi modifica il messaggio: servono sia messageCreate sia messageUpdate.
function createDisboardWaiter(client, channelId, label) {
    let settled = false, timer = null, resolveFn;
    const startedAt = Date.now();
    const promise = new Promise(r => { resolveFn = r; });

    const cleanup = () => {
        clearTimeout(timer);
        client.removeListener('messageCreate', handler);
        client.removeListener('messageUpdate', handler);
    };

    const finish = (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveFn(result);
    };

    function handler(a, b) {
        // messageCreate passa (message), messageUpdate passa (vecchio, nuovo).
        // Si sceglie l'argomento che ha davvero l'autore di Disboard.
        const candidates = [b, a].filter(Boolean);
        const message = candidates.find(m => m.author?.id === DISBOARD_ID) || candidates[0];
        if (!message || message.author?.id !== DISBOARD_ID) return;
        if ((message.channelId || message.channel?.id) !== channelId) return;
        // Risposte precedenti all'invio non ci interessano.
        if (message.createdTimestamp && message.createdTimestamp < startedAt - 5000) return;
        const interactionUser = message.interaction?.user?.id;
        // Il lock per canale rende sicuro il caso senza interaction,
        // ma se l'interaction c'è deve essere la nostra.
        if (interactionUser && interactionUser !== client.user?.id) return;

        const result = classifyDisboard(extractText(message));
        if (result.type === 'empty') return;
        log('INFO', label, `Risposta Disboard: ${result.type}${result.ms ? ` (${formatTime(result.ms)})` : ''}`);
        finish(result);
    }

    timer = setTimeout(() => finish({ type: 'timeout' }), DISBOARD_WAIT_MS);
    client.on('messageCreate', handler);
    client.on('messageUpdate', handler);

    return { promise, cancel: () => finish({ type: 'cancelled' }) };
}
// ───

// ─── INVIO DEL COMANDO /bump ───
// Cerco il comando con l'endpoint del client web e lo invio come interaction:
// sendSlash funziona, ma non rende visibile l'interaction nel canale.
const cmdCache = new Map();

const makeNonce = () => (BigInt(Date.now()) << 22n).toString();

function pruneCmdCache() {
    if (cmdCache.size <= CMD_CACHE_MAX) return;
    const oldest = [...cmdCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) cmdCache.delete(oldest[0]);
}

async function findBumpCommand(client, channel) {
    const isBump = (c) => (c?.name || '').toLowerCase() === 'bump' || (c?.name_localized || '') === 'bump';
    const errors = [];

    for (const withApp of [true, false]) {
        try {
            const query = { limit: 25, type: 1 };
            if (withApp) query.application_id = DISBOARD_ID;
            const data = await client.api.channels[channel.id]['application-commands'].search.get({ query });
            const list = data?.application_commands || [];
            const cmd  = list.find(isBump);
            if (cmd) return cmd;
            errors.push(`search(app=${withApp}): nessun comando bump su ${list.length} risultati`);
        } catch (e) {
            errors.push(`search(app=${withApp}): ${describeApiError(e)}`);
        }
    }

    if (channel.guild?.id) {
        try {
            const data = await client.api.guilds[channel.guild.id]['application-command-index'].get();
            const list = data?.application_commands || [];
            const cmd  = list.find(isBump);
            if (cmd) return cmd;
            errors.push(`index: nessun comando bump su ${list.length} risultati`);
        } catch (e) {
            errors.push(`index: ${describeApiError(e)}`);
        }
    }

    throw new Error(`COMANDO_NON_TROVATO: ${errors.join(' | ')}`);
}

async function postInteraction(client, channel, cmd) {
    const sessionId = client.sessionId;
    if (!sessionId) throw new Error('session_id del gateway non disponibile');

    const payload = {
        type: 2,
        application_id: cmd.application_id || DISBOARD_ID,
        guild_id: channel.guild?.id || null,
        channel_id: channel.id,
        session_id: sessionId,
        data: { application_command: cmd, options: [] },
        nonce: makeNonce(),
        analytics_location: 'slash_ui',
    };

    await client.api.interactions.post({ data: payload });
}

async function sendBumpCommand(acc, channel) {
    const key    = `${acc.id}:${channel.id}`;
    const cached = cmdCache.get(key);
    const fresh  = cached && Date.now() - cached.at <= CMD_CACHE_MS;
    let cmd      = fresh ? cached.cmd : null;
    let findErr  = null;

    if (!cmd) {
        try {
            cmd = await findBumpCommand(acc.client, channel);
            cmdCache.set(key, { cmd, at: Date.now() });
            pruneCmdCache();
        } catch (e) {
            findErr = e;
        }
    }

    if (cmd) {
        try {
            await postInteraction(acc.client, channel, cmd);
            return;
        } catch (e) {
            cmdCache.delete(key);
            throw e;
        }
    }

    if (findErr && is401(describeApiError(findErr))) throw findErr;

    try {
        await channel.sendSlash(DISBOARD_ID, 'bump');
    } catch (e2) {
        throw new Error(`${describeApiError(findErr)} | sendSlash: ${describeApiError(e2)}`);
    }
}
// ───
// ─── BUMP DI UN SERVER ───
// { status: 'success' | 'cooldown' | 'retry' | 'block' | 'accountFatal' | 'noaccount' }
function classifyError(server, acc, e) {
    const m = describeApiError(e);

    if (is401(m)) {
        disableAccount(acc, 'token non valido o revocato');
        return { status: 'accountFatal', reason: m };
    }

    if (/COMANDO_NON_TROVATO|Unknown command|application_command/i.test(m)) {
        const n = (server.unknownCmd.get(acc.label) || 0) + 1;
        server.unknownCmd.set(acc.label, n);
        if (n >= UNKNOWN_CMD_LIMIT) {
            disableAccount(acc, `${UNKNOWN_CMD_LIMIT} errori "unknown command"`);
            return { status: 'accountFatal', reason: m };
        }
        return { status: 'retry', delay: RETRY_BASE_MS * 2, reason: m };
    }

    if (/captcha/i.test(m)) {
        blockAccount(server, acc, m, JOIN_CAPTCHA_BLOCK_MS);
        return { status: 'block', reason: 'captcha' };
    }

    if (/maximum number of guilds|\b30001\b|phone|verify your account/i.test(m)) {
        blockAccount(server, acc, m, JOIN_LIMIT_BLOCK_MS);
        return { status: 'block', reason: m };
    }

    if (/Missing Permissions|Missing Access|\b50001\b|\b50013\b/i.test(m)) {
        blockAccount(server, acc, m);
        return { status: 'block', reason: m };
    }

    if (/\b429\b|rate.?limit/i.test(m)) {
        return { status: 'retry', delay: randInt(5, 15) * 60 * 1000, reason: m };
    }

    return { status: 'retry', reason: m };
}

function scheduleRetry(server, fails) {
    const delay = Math.min(RETRY_BASE_MS * 2 ** Math.max(0, fails - 1), RETRY_MAX_MS);
    server.nextBumpAt = Date.now() + delay;
    return delay;
}

function applyResult(server, r) {
    const now = Date.now();

    switch (r.status) {
        case 'success':
            server.bumps++;
            server.fails = 0;
            server.nextBumpAt = now + BUMP_INTERVAL_MS + randInt(0, JITTER_MAX_MS);
            log('OK', server.label, `Bump confermato (totale ${server.bumps}). Prossimo: ${formatAt(server.nextBumpAt)}`);
            return;

        case 'cooldown':
            server.nextBumpAt = now + (r.ms || BUMP_INTERVAL_MS) + randInt(0, 30_000);
            log('COOLDOWN', server.label, `Cooldown Disboard ${formatTime(r.ms || BUMP_INTERVAL_MS)}. Prossimo: ${formatAt(server.nextBumpAt)}`);
            return;

        case 'block':
            server.fails++;
            server.nextBumpAt = now + 2 * 60 * 1000;
            log('WARN', server.label, `Blocco account, riprovo con un altro: ${r.reason}`);
            return;

        case 'accountFatal':
            server.fails++;
            server.nextBumpAt = now + Math.min(RETRY_BASE_MS * 4, RETRY_MAX_MS);
            return;

        case 'noaccount': {
            if (server.disabled) return;
            const alive = server.accounts.some(a => !a.disabled);
            if (!alive) {
                server.disabled = true;
                server.reason   = 'nessun account attivo';
                log('ERROR', server.label, 'Nessun account attivo: server disattivato.');
                return;
            }
            server.nextBumpAt = now + 10 * 60 * 1000;
            log('WARN', server.label, 'Nessun account disponibile ora (tutti bloccati), riprovo tra 10m.');
            return;
        }

        default: {
            server.fails++;
            const delay = r.delay || scheduleRetry(server, server.fails);
            server.nextBumpAt = now + delay;
            log('WARN', server.label, `Riprovo tra ${formatTime(delay)}: ${r.reason || 'errore'}`);
        }
    }
}

async function attemptBump(server, acc) {
    const channel = acc.client?.channels?.cache?.get(server.channelId);
    if (!channel) {
        blockAccount(server, acc, 'canale non in cache');
        return { status: 'block', reason: 'canale mancante' };
    }

    const waiter = createDisboardWaiter(acc.client, server.channelId, server.label);

    try {
        await sendBumpCommand(acc, channel);
        log('BUMP', server.label, `Comando inviato con ${acc.label}, attendo la risposta...`);
    } catch (e) {
        waiter.cancel();
        return classifyError(server, acc, e);
    }

    const res = await waiter.promise;

    if (res.type === 'success') {
        server.unknownCmd.set(acc.label, 0);
        return { status: 'success' };
    }
    if (res.type === 'cooldown') return { status: 'cooldown', ms: res.ms };
    if (res.type === 'down')    return { status: 'retry', delay: 10 * 60 * 1000, reason: 'Disboard down' };
    if (res.type === 'timeout') return { status: 'retry', delay: 15 * 60 * 1000, reason: 'nessuna risposta entro il timeout' };
    if (res.type === 'cancelled') return { status: 'retry', delay: 60 * 1000, reason: 'attesa annullata' };
    return { status: 'retry', delay: RETRY_BASE_MS, reason: `risposta non riconosciuta: "${res.text || ''}"` };
}

async function doBump(server) {
    if (server.disabled) return;

    // Un solo bump alla volta per canale, anche con server duplicati in config.
    if (channelLocks.has(server.channelId)) {
        server.nextBumpAt = Date.now() + 60 * 1000;
        return;
    }
    channelLocks.add(server.channelId);

    try {
        let result = { status: 'noaccount' };
        let tries  = 0;

        while (tries < server.accounts.length) {
            if (server.disabled) break;

            const acc = nextAccount(server);
            if (!acc) break;
            tries++;

            if (!acc.ready && !(await loginAccount(acc))) continue;
            if (!acc.client) continue;
            if (!(await ensureMember(server, acc))) continue;

            result = await attemptBump(server, acc);
            // 'block' = problema del singolo account su questo server: provo il prossimo.
            if (result.status !== 'block') break;
        }

        applyResult(server, result);
    } finally {
        channelLocks.delete(server.channelId);
    }
}

async function bumpServer(server) {
    if (server.running || stopping) return;
    server.running = true;
    try {
        await doBump(server);
    } catch (e) {
        server.fails++;
        server.nextBumpAt = Date.now() + scheduleRetry(server, server.fails);
        log('ERROR', server.label, `Errore non gestito: ${describeApiError(e)}`);
    } finally {
        server.running = false;
        saveState();
    }
}
// ───

// ─── PREFLIGHT ───
// Verifica canale, guild, tipo e permesso di scrittura: richiede che l'account sia dentro.
async function verifyFromInside(server, acc, inv) {
    let channel;
    try {
        channel = await acc.client.api.channels[server.channelId].get();
    } catch (e) {
        const m = describeApiError(e);
        if (is401(m)) { disableAccount(acc, 'token non valido'); return { fatal: true, reason: 'token non valido' }; }
        if (/\b404\b|\b10003\b|\b10004\b/i.test(m)) return { fatal: true, reason: `canale inaccessibile (${server.channelId})` };
        return { warn: `lettura canale fallita: ${m}` };
    }

    if (!channel.guild_id) return { fatal: true, reason: 'il canale non appartiene a una guild' };
    server.guildId = channel.guild_id;

    if (inv && inv.guild.id !== channel.guild_id)
        return { fatal: true, reason: `INVITE_${server.n} è della guild ${inv.guild.id}, il canale della guild ${channel.guild_id}` };

    if (!TEXT_CHANNELS.has(channel.type))
        return { fatal: true, reason: `il canale #${channel.name || server.channelId} non è testuale (tipo ${channel.type})` };

    try {
        await acc.client.api.channels[server.channelId].typing.post();
    } catch (e) {
        const m = describeApiError(e);
        if (/Missing Permissions|Missing Access|\b50001\b|\b50013\b/i.test(m))
            return { fatal: true, reason: `${acc.label} non può scrivere in #${channel.name || server.channelId}` };
        if (/\b404\b/i.test(m)) return { warn: 'permesso di scrittura non verificabile (account fuori)' };
        return { warn: `probe di scrittura fallito: ${m}` };
    }

    server.pendingVerify = false;
    return { ok: true, name: channel.name };
}

async function preflight(server) {
    const acc = server.accounts.find(a => !a.disabled && a.ready);
    if (!acc) return { fatal: true, reason: 'nessun account connesso' };

    // Senza invito l'account deve essere già dentro, altrimenti non c'è modo di entrare.
    if (!server.invite) {
        if (!acc.client.channels.cache.has(server.channelId))
            return { fatal: true, reason: `nessun INVITE_${server.n} e account fuori dal server` };
        return verifyFromInside(server, acc, null);
    }

    let inv = null;
    try {
        inv = await acc.client.api.invites[server.invite].get({
            query: { with_counts: true, with_expiration: true },
        });
    } catch (e) {
        const m = describeApiError(e);
        if (is401(m)) { disableAccount(acc, 'token non valido'); return { fatal: true, reason: 'token non valido' }; }
        return { fatal: true, reason: `invito non leggibile: ${m}` };
    }

    if (!inv?.guild) return { fatal: true, reason: 'invito senza guild' };
    if (inv.expires_at && new Date(inv.expires_at).getTime() <= Date.now())
        return { fatal: true, reason: `invito scaduto il ${formatAt(new Date(inv.expires_at).getTime())}` };
    if (inv.max_uses && inv.uses >= inv.max_uses)
        return { fatal: true, reason: `invito esaurito (${inv.uses}/${inv.max_uses})` };
    if (inv.max_uses && inv.max_uses - inv.uses < server.accounts.length)
        log('WARN', server.label, `invito con ${inv.max_uses - inv.uses} usi residui per ${server.accounts.length} account`);

    server.inviteGuildId = inv.guild.id;

    // Caso pulito: l'invito è stato creato nel canale configurato, coerenza dimostrata.
    if (inv.channel?.id === server.channelId) {
        server.pendingVerify = false;
        return { ok: true, name: `invito diretto a ${server.channelId} (guild ${inv.guild.id})` };
    }

    // Invito su un altro canale: se l'account è già dentro verifico subito.
    if (acc.client.channels.cache.has(server.channelId)) return verifyFromInside(server, acc, inv);

    server.pendingVerify = true;
    return { warn: `INVITE_${server.n} punta al canale ${inv.channel?.id || '?'}, coerenza con CHANNEL_ID_${server.n} verificata al primo join` };
}

// Dopo un join riuscito il canale è leggibile: è qui che si chiude la verifica.
async function verifyAfterJoin(server, acc) {
    let channel;
    try {
        channel = await acc.client.api.channels[server.channelId].get();
    } catch (e) {
        log('WARN', acc.label, `Verifica post-join non riuscita: ${describeApiError(e)}`);
        return true;
    }

    server.guildId = channel.guild_id || server.guildId;

    if (server.inviteGuildId && channel.guild_id && channel.guild_id !== server.inviteGuildId) {
        server.disabled = true;
        server.reason   = `INVITE_${server.n} è della guild ${server.inviteGuildId}, il canale della guild ${channel.guild_id}`;
        log('ERROR', server.label, `Incoerente: ${server.reason}. Server escluso.`);
        return false;
    }

    if (!TEXT_CHANNELS.has(channel.type)) {
        server.disabled = true;
        server.reason   = `canale #${channel.name || server.channelId} non testuale (tipo ${channel.type})`;
        log('ERROR', server.label, `${server.reason}. Server escluso.`);
        return false;
    }

    server.pendingVerify = false;
    return true;
}

async function runPreflight() {
    if (process.env.PREFLIGHT === '0') {
        log('WARN', 'BOOT', 'Preflight disattivato da PREFLIGHT=0.');
        return;
    }
    for (const s of SERVERS) {
        if (s.disabled) continue;
        const r = await preflight(s);
        if (r.fatal) {
            s.disabled = true;
            s.reason   = r.reason;
            log('ERROR', s.label, `Escluso: ${r.reason}`);
        } else if (r.warn) {
            log('WARN', s.label, r.warn);
        } else {
            log('OK', s.label, `Coerente: ${r.name}`);
        }
        await sleep(1000);
    }
}
// ───

// ─── SCHEDULER ───
// Un server alla volta, distanziati da STAGGER_MS: la rotazione non parte
// mai in parallelo su tutta la lista.
let globalNextStart = Date.now() + 5000;

async function schedulerLoop() {
    while (!stopping) {
        try {
            const now = Date.now();

            if (now >= globalNextStart) {
                const due = SERVERS
                    .filter(s => !s.disabled && !s.running && s.nextBumpAt <= now && usable(s).length > 0)
                    .sort((a, b) => a.nextBumpAt - b.nextBumpAt);

                if (due.length > 0) {
                    const server = due[0];
                    globalNextStart = now + STAGGER_MS + randInt(0, JITTER_MAX_MS);
                    bumpServer(server).catch((e) => log('ERROR', server.label, describe(e)));
                } else {
                    // Nessun server pronto: riprovo tra un minuto senza consumare lo slot globale.
                    globalNextStart = now + 60 * 1000;
                }
            }
        } catch (e) {
            log('ERROR', 'SCHED', describeApiError(e));
        }

        await sleep(TIMING.tickMs);
    }
}
// ───

// ─── BOOT / SHUTDOWN ───
function summary() {
    for (const s of SERVERS) {
        const accs = s.accounts.map(a => `${a.label}${a.disabled ? ' (off)' : ''}`).join(', ');
        log('INFO', 'CONFIG', `${s.label} canale ${s.channelId} | account: ${accs} | invito: ${s.invite ? 'sì' : 'no'}`);
    }
}

async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    log('WARN', 'BOOT', `${signal} ricevuto, salvo lo stato e chiudo.`);
    saveState();
    for (const acc of ACCOUNTS) {
        try { acc.client?.destroy(); } catch (_) { /* ignora */ }
    }
    await sleep(TIMING.shutdownMs);
    process.exit(0);
}

async function main() {
    const { servers, accounts, warnings } = buildServers();
    SERVERS  = servers;
    ACCOUNTS = accounts;

    for (const w of warnings) log('WARN', 'CONFIG', w);

    if (SERVERS.length === 0) {
        log('ERROR', 'BOOT', 'Nessun server configurato (CHANNEL_ID_n + TOKEN_n). Esco.');
        process.exit(1);
    }

    restoreState();
    summary();

    // Login iniziale scaglionato: non aprire 10 sessioni nello stesso istante.
    for (const acc of ACCOUNTS) {
        if (stopping) break;
        await loginAccount(acc);
        await sleep(2000);
    }

    for (const s of SERVERS) {
        const alive = s.accounts.filter(a => !a.disabled);
        if (alive.length === 0) {
            s.disabled = true;
            s.reason   = 'nessun account attivo';
            log('ERROR', s.label, 'Nessun account attivo, server escluso.');
        } else if (s.accounts.some(a => !a.disabled && a.ready)) {
            log('OK', 'BOOT', `${s.label} pronto (${alive.length} account).`);
        }
    }

    await runPreflight();

    const attivi = SERVERS.filter(s => !s.disabled).length;
    log('INFO', 'BOOT', `${attivi} server attivi, ${SERVERS.length - attivi} esclusi.`);
    if (attivi === 0) {
        log('ERROR', 'BOOT', 'Nessun server valido, esco.');
        process.exit(1);
    }

    saveState();
    log('INFO', 'BOOT', 'Avviato.');
    schedulerLoop();
}

process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (e) => log('ERROR', 'PROC', `Promise non gestita: ${describeApiError(e)}`));

module.exports = {
    TIMING, buildServers, usable, isBlocked, blockAccount, disableAccount,
    validateInvite, ensureMember, explainJoinError, classifyError,
    parseInvite, parseDurationMs, classifyDisboard, extractText,
    preflight, runPreflight, verifyFromInside, verifyAfterJoin,
};

if (require.main === module) {
    main().catch((e) => {
        log('ERROR', 'BOOT', `Avvio fallito: ${describeApiError(e)}`);
        process.exit(1);
    });
}
