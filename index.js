'use strict';

// ============================================================
//  DISBOARD AUTO BUMPER v2.0
//  - Fino a 10 server. Per ogni server 1 o 2 account che si ALTERNANO (rotazione)
//  - Gli account che non sono nel server ci entrano da soli con l'invito (INVITE_n)
//  - Il bump conta SOLO se Disboard conferma; il cooldown reale decide il prossimo tentativo
//  - Se un account muore (token rifiutato) o non ha accesso, l'altro lo sostituisce
//  - Stato salvato su file (resume dopo un redeploy)
//
//  Variabili per il server n (n = 1..10):
//    CHANNEL_ID_n   canale dove Disboard risponde a /bump        (obbligatoria)
//    TOKEN_n        account A                                    (obbligatoria)
//    TOKEN_n_B      account B, si alterna con A                  (opzionale)
//    INVITE_n       codice o link d'invito del server            (serve se gli account non sono dentro)
// ============================================================

const { Client } = require('discord.js-selfbot-v13');
const fs = require('fs');

// ─── CONFIG ────────────────────────────────────────────────
const MAX_SERVERS      = 10;
const DISBOARD_ID      = '302050872383242240';
const BUMP_INTERVAL_MS = 2 * 60 * 60 * 1000;   // cooldown Disboard per server
const STAGGER_MS       = 30 * 60 * 1000;       // distanza tra i primi bump dei server
const JITTER_MAX_MS    = 10 * 60 * 1000;       // jitter casuale aggiunto all'intervallo
const RETRY_BASE_MS    = 2 * 60 * 1000;        // backoff: 2, 4, 8, 16, 32, 60 min (max)
const RETRY_MAX_MS     = 60 * 60 * 1000;
const DISBOARD_WAIT_MS = 20 * 1000;
const UNKNOWN_CMD_LIMIT = 8;
const LOGIN_RETRIES    = 3;
const CMD_CACHE_MS     = 12 * 60 * 60 * 1000;
const STATE_FILE       = process.env.STATE_FILE || './bump_state.json';
const STATE_VERSION    = 3;
// Modificabili (i test li accorciano)
const TIMING = { joinDelayMs: [20_000, 60_000], afterJoinMs: 4_000, loginGapMs: 3_000 };
// ───────────────────────────────────────────────────────────

// ─── UTILITIES ─────────────────────────────────────────────
function log(level, label, msg) {
    const time  = new Date().toLocaleString('it-IT', { timeZone: 'Europe/Rome' });
    const icons = { INFO: '📋', OK: '✅', WARN: '⚠️ ', ERROR: '❌', WAIT: '⏳', BUMP: '🚀', JOIN: '🚪' };
    console.log(`[${time}] ${icons[level] || '•'} [${level}] [${label}] ${msg}`);
}
const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const sleep   = ms => new Promise(r => setTimeout(r, ms));
const formatAt = ts => new Date(ts).toLocaleString('it-IT', { timeZone: 'Europe/Rome' });

function formatTime(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ${s % 60}s`;
}

// Toglie spazi e virgolette che spesso finiscono nelle variabili d'ambiente
function cleanEnv(v) {
    if (v == null) return '';
    return String(v).trim().replace(/^["'`]+|["'`]+$/g, '').trim();
}

// Accetta "abc123", "discord.gg/abc123", "https://discord.com/invite/abc123?x=1"
function parseInvite(v) {
    const s = cleanEnv(v);
    if (!s) return '';
    const m = s.match(/(?:discord\.gg\/|discord(?:app)?\.com\/invite\/)?([A-Za-z0-9-]{2,32})\/?(?:\?.*)?$/);
    return m ? m[1] : '';
}

function describeApiError(e) {
    const status = e?.httpStatus ?? e?.status ?? '';
    const code   = e?.code ?? '';
    return `${status} ${code} ${e?.message || e}`.replace(/\s+/g, ' ').trim();
}
const is401 = s => /\b401\b|Unauthorized|invalid token|TOKEN_INVALID|TOKEN_401/i.test(s);
// ───────────────────────────────────────────────────────────

// ─── CONFIGURAZIONE SERVER / ACCOUNT ───────────────────────
// Un account = un token (se lo stesso token serve più server usa un solo login).
function buildServers(env = process.env) {
    const accounts = new Map();
    const servers = [];
    const warnings = [];

    for (let n = 1; n <= MAX_SERVERS; n++) {
        const channelId = cleanEnv(env[`CHANNEL_ID_${n}`]);
        const tokens = [['A', cleanEnv(env[`TOKEN_${n}`])], ['B', cleanEnv(env[`TOKEN_${n}_B`])]].filter(([, t]) => t);
        if (!channelId && tokens.length === 0) continue;
        if (!channelId)                     { warnings.push(`CHANNEL_ID_${n} mancante: server ${n} ignorato.`); continue; }
        if (!/^\d{17,20}$/.test(channelId)) { warnings.push(`CHANNEL_ID_${n} non è un ID valido (solo numeri, 17-20 cifre): server ${n} ignorato.`); continue; }
        if (tokens.length === 0)            { warnings.push(`TOKEN_${n} mancante: server ${n} ignorato.`); continue; }

        const rawInvite = cleanEnv(env[`INVITE_${n}`]);
        const invite = parseInvite(rawInvite);
        if (rawInvite && !invite) warnings.push(`INVITE_${n} non è un invito valido: lo ignoro.`);

        const accs = [];
        const seen = new Set();
        for (const [slot, token] of tokens) {
            if (seen.has(token)) { warnings.push(`TOKEN_${n}_B è uguale a TOKEN_${n}: lo ignoro.`); continue; }
            seen.add(token);
            if (!accounts.has(token)) {
                accounts.set(token, { id: accounts.size + 1, label: `S${n}-${slot}`, token, client: null, disabled: false, reason: '' });
            }
            accs.push(accounts.get(token));
        }
        servers.push({
            n, label: `Server ${n}`, channelId, invite, accounts: accs,
            blocked: new Map(),    // accId -> motivo: account escluso solo da questo server
            unknownCmd: new Map(), // accId -> errori "comando non trovato" consecutivi
            nextBumpAt: 0, rotation: 0, failStreak: 0, bumps: 0, fails: 0, disabled: false, reason: '',
        });
    }
    return { servers, accounts: [...accounts.values()], warnings };
}

let SERVERS = [];
let ACCOUNTS = [];

const usable = (server) => server.accounts.filter(a => !a.disabled && !server.blocked.has(a.id));

function disableAccount(acc, reason) {
    if (acc.disabled) return;
    acc.disabled = true;
    acc.reason = reason;
    try { acc.client?.destroy(); } catch (_) { /* ignore */ }
    log('ERROR', acc.label, `⛔ Account DISABILITATO su tutti i server: ${reason}`);
}

function blockAccount(server, acc, reason) {
    if (server.blocked.has(acc.id)) return;
    server.blocked.set(acc.id, reason);
    log('ERROR', `${server.label}/${acc.label}`, `⛔ Account escluso da questo server: ${reason}`);
}
// ───────────────────────────────────────────────────────────

// ─── STATO PERSISTENTE ─────────────────────────────────────
function loadState() {
    try {
        if (fs.existsSync(STATE_FILE)) {
            const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
            if (s && s.version === STATE_VERSION && s.servers) return s;
        }
    } catch (_) { /* file corrotto o vecchio formato: si riparte */ }
    return { version: STATE_VERSION, servers: {} };
}

function saveState() {
    const state = { version: STATE_VERSION, servers: {} };
    for (const s of SERVERS) state.servers[s.n] = { nextBumpAt: s.nextBumpAt, rotation: s.rotation, bumps: s.bumps, fails: s.fails };
    try {
        fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state, null, 2));
        fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
    } catch (e) {
        log('WARN', 'SISTEMA', `Stato non salvato: ${e.message}`);
    }
}
// ───────────────────────────────────────────────────────────

// ─── LOGIN ─────────────────────────────────────────────────
async function loginAccount(acc) {
    const client = new Client({ checkUpdate: false });
    acc.client = client;

    client.on('ready',       () => log('OK', acc.label, `Connesso come ${client.user.tag}`));
    client.on('error',       e  => log('ERROR', acc.label, `Errore client: ${e.message}`));
    client.on('warn',        m  => log('WARN', acc.label, m));
    client.on('invalidated', () => disableAccount(acc, 'sessione invalidata da Discord (token revocato o account loggato altrove).'));

    for (let attempt = 1; attempt <= LOGIN_RETRIES; attempt++) {
        try {
            log('INFO', acc.label, attempt === 1 ? 'Login...' : `Login, tentativo ${attempt}/${LOGIN_RETRIES}...`);
            await client.login(acc.token);
            for (let i = 0; i < 60 && !client.readyAt; i++) await sleep(500);
            return true;
        } catch (e) {
            const m = e?.message || String(e);
            if (is401(m)) { disableAccount(acc, `token non valido (${m}). Va rigenerato.`); return false; }
            log('WARN', acc.label, `Login fallito: ${m}`);
            if (attempt < LOGIN_RETRIES) await sleep(5000 * attempt);
        }
    }
    disableAccount(acc, `login fallito dopo ${LOGIN_RETRIES} tentativi.`);
    return false;
}
// ───────────────────────────────────────────────────────────

// ─── ENTRARE NEL SERVER CON L'INVITO ───────────────────────
// true = l'account vede il canale (è dentro), false = non lo vede, null = non so (errore di rete ecc.)
async function checkMember(acc, server) {
    const c = acc.client;
    if (c.channels.cache.has(server.channelId)) return true;
    try {
        const ch = await c.channels.fetch(server.channelId);
        return !!ch;
    } catch (e) {
        const m = e?.message || '';
        if (is401(m)) throw e;
        if (/Unknown Channel|Missing Access|Unknown Guild|\b50001\b|\b10003\b|\b10004\b/i.test(m)) return false;
        return null;
    }
}

function explainJoinError(e) {
    const m = e?.message || String(e);
    if (is401(m))                                   return { tokenDead: true, reason: `token rifiutato da Discord (${m})` };
    if (/captcha/i.test(m))                         return { reason: 'Discord chiede un captcha per entrare. Entra a mano con questo account (apri il link d\'invito dall\'app o dal sito), poi riavvia il bot.' };
    if (/Unknown Invite|\b10006\b/i.test(m))        return { reason: 'invito non valido o scaduto. Crea un invito permanente (scadenza: mai, usi illimitati).' };
    if (/banned|\b40007\b/i.test(m))                return { reason: 'questo account è bannato da quel server.' };
    if (/maximum number of guilds|\b30001\b/i.test(m)) return { reason: 'l\'account è già nel numero massimo di server.' };
    if (/acceptInvite is not a function/i.test(m))  return { reason: 'la libreria è troppo vecchia: aggiorna discord.js-selfbot-v13.' };
    return { reason: `ingresso fallito: ${m}` };
}

// Controlla che l'account sia nel server; se non c'è prova a entrare con l'invito. Ritorna true se utilizzabile.
async function ensureMember(server, acc) {
    const tag = `${server.label}/${acc.label}`;
    let state;
    try { state = await checkMember(acc, server); } catch (e) { disableAccount(acc, `token rifiutato da Discord (${e.message}).`); return false; }
    if (state === true) { log('INFO', tag, 'Già nel server.'); return true; }
    if (state === null) { log('WARN', tag, 'Non riesco a verificare se è nel server (errore temporaneo): proseguo.'); return true; }

    if (!server.invite) {
        blockAccount(server, acc, `non è nel server e INVITE_${server.n} non è impostato. Metti il codice d'invito del server in INVITE_${server.n}.`);
        return false;
    }
    if (typeof acc.client.acceptInvite !== 'function') {
        blockAccount(server, acc, explainJoinError(new Error('acceptInvite is not a function')).reason);
        return false;
    }

    // Gli ingressi sono distanziati: più account che entrano nello stesso istante sono un pessimo segnale per Discord
    const wait = randInt(TIMING.joinDelayMs[0], TIMING.joinDelayMs[1]);
    log('JOIN', tag, `Non è nel server: entro con l'invito "${server.invite}" tra ${Math.round(wait / 1000)}s...`);
    await sleep(wait);
    try {
        await acc.client.acceptInvite(server.invite);
    } catch (e) {
        const x = explainJoinError(e);
        if (x.tokenDead) disableAccount(acc, x.reason); else blockAccount(server, acc, x.reason);
        return false;
    }
    await sleep(TIMING.afterJoinMs);

    let after = null;
    try { after = await checkMember(acc, server); } catch (_) { /* gestito sotto */ }
    if (after === false) {
        blockAccount(server, acc, 'è entrato nel server ma non vede il canale: controlla i permessi del canale e la schermata "accetta le regole" / verifica del server.');
        return false;
    }
    log('OK', tag, 'Entrato nel server!');
    return true;
}
// ───────────────────────────────────────────────────────────

// ─── ANALISI RISPOSTA DISBOARD ─────────────────────────────
function parseDurationMs(text) {
    let ms = 0, found = false;
    const h = text.match(/(\d+)\s*(?:hours?|hrs?|ore|ora)\b/);
    const m = text.match(/(\d+)\s*(?:minutes?|mins?|minuti|minuto)\b/);
    const s = text.match(/(\d+)\s*(?:seconds?|secs?|secondi|secondo)\b/);
    if (h) { ms += parseInt(h[1], 10) * 3600000; found = true; }
    if (m) { ms += parseInt(m[1], 10) * 60000;   found = true; }
    if (s) { ms += parseInt(s[1], 10) * 1000;    found = true; }
    return found ? ms : null;
}

// { type: 'empty' | 'success' | 'cooldown' | 'down' | 'unknown', ms? }
function classifyDisboard(rawText) {
    const t = (rawText || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (!t) return { type: 'empty' };
    const cooldownWords = /(please wait|wait another|cooldown|aspetta|attendi|devi aspettare|can be bumped|puoi bumpare)/;
    const successWords  = /(bump done|bump effettuato|successfully bumped|server bumped|👍|thumbsup)/;
    if (cooldownWords.test(t)) return { type: 'cooldown', ms: parseDurationMs(t) };
    if (successWords.test(t))  return { type: 'success' };
    const dur = parseDurationMs(t);
    if (dur) return { type: 'cooldown', ms: dur };
    if (/\b(down|error|errore|try again|riprova|unavailable)\b/.test(t)) return { type: 'down' };
    return { type: 'unknown' };
}

function extractText(message) {
    const parts = [message.content || ''];
    for (const e of message.embeds || []) {
        parts.push(e.title || '', e.description || '', e.footer?.text || '');
        for (const f of e.fields || []) parts.push(`${f.name} ${f.value}`);
    }
    return parts.join(' ');
}

// Aspetta la risposta di Disboard al NOSTRO comando (messageCreate + messageUpdate: Disboard prima mostra
// "thinking..." e poi modifica il messaggio).
function createDisboardWaiter(client, channelId, label) {
    let settled = false, timer = null, resolveFn;
    const promise = new Promise(r => { resolveFn = r; });
    const cleanup = () => {
        clearTimeout(timer);
        client.removeListener('messageCreate', handler);
        client.removeListener('messageUpdate', handler);
    };
    const finish = result => { if (settled) return; settled = true; cleanup(); resolveFn(result); };

    function handler(a, b) {
        const message = b || a;
        if (!message || message.author?.id !== DISBOARD_ID) return;
        if ((message.channelId || message.channel?.id) !== channelId) return;
        const interactionUser = message.interaction?.user?.id;
        if (interactionUser && interactionUser !== client.user?.id) return;
        const text = extractText(message);
        const result = classifyDisboard(text);
        if (result.type === 'empty') return;
        log('INFO', label, `Disboard: "${text.replace(/\s+/g, ' ').trim().slice(0, 100)}"`);
        finish(result);
    }
    timer = setTimeout(() => finish({ type: 'timeout' }), DISBOARD_WAIT_MS);
    client.on('messageCreate', handler);
    client.on('messageUpdate', handler);
    return { promise, cancel: () => finish({ type: 'cancelled' }) };
}
// ───────────────────────────────────────────────────────────

// ─── INVIO DEL COMANDO /bump ───────────────────────────────
// Cerco il comando con l'endpoint del client web e invio io l'interazione: gli errori di Discord restano
// visibili (channel.sendSlash li nasconde e dice solo "Bot/Application doesn't exist").
const cmdCache = new Map();

function makeNonce() { return String((BigInt(Date.now()) - 1420070400000n) << 22n); }

async function findBumpCommand(client, channel) {
    const isBump = c => c && c.name === 'bump' && c.application_id === DISBOARD_ID;
    const errors = [];
    for (const withApp of [true, false]) {
        try {
            const query = { type: 1, query: 'bump', limit: 25, include_applications: false };
            if (withApp) query.application_id = DISBOARD_ID;
            const data = await client.api.channels[channel.id]['application-commands'].search.get({ query });
            const list = data?.application_commands || [];
            const cmd = list.find(isBump);
            if (cmd) return cmd;
            errors.push(`search${withApp ? '+app' : ''}: ${list.length} risultati, nessun /bump di Disboard`);
        } catch (e) { errors.push(`search${withApp ? '+app' : ''}: ${describeApiError(e)}`); }
    }
    if (channel.guild?.id) {
        try {
            const data = await client.api.guilds[channel.guild.id]['application-command-index'].get();
            const list = data?.application_commands || [];
            const cmd = list.find(isBump);
            if (cmd) return cmd;
            errors.push(`index: ${list.length} comandi, nessun /bump di Disboard`);
        } catch (e) { errors.push(`index: ${describeApiError(e)}`); }
    }
    const joined = errors.join(' | ');
    throw new Error(`${is401(joined) ? 'TOKEN_401' : 'COMANDO_NON_TROVATO'} — ${joined}`);
}

async function postInteraction(client, channel, cmd) {
    const sessionId = client.sessionId || client.ws?.shards?.first?.()?.sessionId || client.ws?.shards?.get?.(0)?.sessionId;
    if (!sessionId) throw new Error('session_id del gateway non disponibile (client non pronto?)');
    const payload = {
        type: 2,
        application_id: cmd.application_id,
        guild_id: channel.guild?.id,
        channel_id: channel.id,
        session_id: sessionId,
        data: { version: cmd.version, id: cmd.id, name: cmd.name, type: cmd.type ?? 1, options: [], application_command: cmd, attachments: [] },
        nonce: makeNonce(),
        analytics_location: 'slash_ui',
    };
    await client.api.interactions.post({ data: payload, body: payload, useFormDataPayloadJSON: true });
}

async function sendBumpCommand(acc, channel) {
    const key = `${acc.id}:${channel.id}`;
    let cached = cmdCache.get(key);
    if (cached && Date.now() - cached.at > CMD_CACHE_MS) cached = null;
    let cmd = cached?.cmd || null;
    let findErr = null;
    if (!cmd) {
        try { cmd = await findBumpCommand(acc.client, channel); cmdCache.set(key, { at: Date.now(), cmd }); }
        catch (e) { findErr = e; }
    }
    if (cmd) {
        try { await postInteraction(acc.client, channel, cmd); }
        catch (e) { cmdCache.delete(key); throw e; } // niente fallback: rischierei un doppio invio
        return;
    }
    if (/TOKEN_401/.test(findErr.message)) throw findErr;
    try { await channel.sendSlash(DISBOARD_ID, 'bump'); }
    catch (e2) { throw new Error(`${findErr.message} | sendSlash: ${e2.message}`); }
}
// ───────────────────────────────────────────────────────────

// ─── BUMP DI UN SERVER ─────────────────────────────────────
// { status: 'success' | 'cooldown' | 'retry' | 'accountFatal', ms?, reason?, scope?: 'token' | 'server' }
function classifyError(server, acc, e) {
    const m = e?.message || String(e);
    if (is401(m)) {
        return { status: 'accountFatal', scope: 'token', reason: `Discord risponde 401 Unauthorized: il token di ${acc.label} è stato revocato o invalidato. Va rigenerato.` };
    }
    if (/COMANDO_NON_TROVATO|Bot\/Application doesn't exist|Could not find a valid command/i.test(m)) {
        const n = (server.unknownCmd.get(acc.id) || 0) + 1;
        server.unknownCmd.set(acc.id, n);
        if (n >= UNKNOWN_CMD_LIMIT) return { status: 'accountFatal', scope: 'server', reason: `comando /bump non trovato da ${n} tentativi (${m})` };
        return { status: 'retry', reason: m };
    }
    if (/Missing Permissions|Missing Access|\b50001\b|\b50013\b/i.test(m)) return { sta
