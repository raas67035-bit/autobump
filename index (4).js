'use strict';

// ============================================================
//  DISBOARD AUTO BUMPER v1.2
//  - Ogni account ha il proprio timer (niente loop sequenziale bloccante)
//  - Account principali sfalsati di 30 min, intervallo 2h + 0-10 min di jitter
//  - Account "extra" (default: il 5) fuori ciclo, intervallo 2h30-2h45
//  - Il bump conta SOLO se Disboard conferma; il cooldown reale viene letto
//    dalla risposta e usato per pianificare il prossimo tentativo
//  - Retry con backoff esponenziale (non bloccano gli altri account)
//  - Errori di configurazione (token, Disboard assente nel server, permessi)
//    disabilitano solo quell'account, con un messaggio chiaro
//  - Stato persistente per account (resume dopo redeploy)
// ============================================================

const { Client } = require('discord.js-selfbot-v13');
const fs = require('fs');

// ─── CONFIG ────────────────────────────────────────────────
const ACCOUNT_COUNT = 5;
// Numeri degli account fuori ciclo, es. EXTRA_ACCOUNTS="5" oppure "4,5"
const EXTRA_ACCOUNTS = (process.env.EXTRA_ACCOUNTS || '5')
    .split(',').map(s => parseInt(s.trim(), 10)).filter(Number.isFinite);

const DISBOARD_ID         = '302050872383242240';
const BUMP_INTERVAL_MS    = 2 * 60 * 60 * 1000;   // cooldown Disboard per server
const STAGGER_MS          = 30 * 60 * 1000;       // distanza tra account principali
const JITTER_MAX_MS       = 10 * 60 * 1000;       // jitter casuale aggiunto all'intervallo
const EXTRA_MIN_MS        = 150 * 60 * 1000;
const EXTRA_MAX_MS        = 165 * 60 * 1000;
const EXTRA_START_MIN_MS  = 60 * 60 * 1000;
const EXTRA_START_MAX_MS  = 120 * 60 * 1000;
const RETRY_BASE_MS       = 2 * 60 * 1000;        // backoff: 2, 4, 8, 16, 32, 60 min (max)
const RETRY_MAX_MS        = 60 * 60 * 1000;
const DISBOARD_WAIT_MS    = 20 * 1000;            // attesa risposta (Disboard fa defer + edit)
const UNKNOWN_CMD_LIMIT   = 8;                    // "Bot/Application doesn't exist" consecutivi prima di disabilitare
const LOGIN_RETRIES       = 3;
const STATE_FILE          = process.env.STATE_FILE || './bump_state.json';
const STATE_VERSION       = 2;
// Test rapido: BUMP_NOW=2 (o 1,2) esegue subito il bump solo su quegli account
const BUMP_NOW = (process.env.BUMP_NOW || '').split(',').map(x => parseInt(x.trim(), 10)).filter(Number.isFinite);
// ───────────────────────────────────────────────────────────

// ─── UTILITIES ─────────────────────────────────────────────
function log(level, label, msg) {
    const time  = new Date().toLocaleString('it-IT', { timeZone: 'Europe/Rome' });
    const icons = { INFO: '📋', OK: '✅', WARN: '⚠️ ', ERROR: '❌', WAIT: '⏳', BUMP: '🚀' };
    console.log(`[${time}] ${icons[level] || '•'} [${level}] [${label}] ${msg}`);
}

const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const sleep   = ms => new Promise(r => setTimeout(r, ms));

function formatTime(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ${s % 60}s`;
}

function formatAt(ts) {
    return new Date(ts).toLocaleString('it-IT', { timeZone: 'Europe/Rome' });
}

// Toglie spazi e virgolette che spesso finiscono nelle variabili d'ambiente
function cleanEnv(v) {
    if (v == null) return '';
    return String(v).trim().replace(/^["'`]+|["'`]+$/g, '').trim();
}
// ───────────────────────────────────────────────────────────

// ─── ACCOUNT ───────────────────────────────────────────────
const ACCOUNTS = Array.from({ length: ACCOUNT_COUNT }, (_, k) => {
    const n = k + 1;
    return {
        n,
        label: `Account ${n}`,
        token: cleanEnv(process.env[`TOKEN_${n}`]),
        channelId: cleanEnv(process.env[`CHANNEL_ID_${n}`]),
        extra: EXTRA_ACCOUNTS.includes(n),
        client: null,
        disabled: false,
        disabledReason: '',
        nextBumpAt: 0,
        failStreak: 0,
        unknownCmdStreak: 0,
        bumpCmd: null,
        bumpCmdAt: 0,
        bumps: 0,
        fails: 0,
    };
});

function disable(acc, reason) {
    if (acc.disabled) return;
    acc.disabled = true;
    acc.disabledReason = reason;
    log('ERROR', acc.label, `⛔ Account DISABILITATO: ${reason} Gli altri account continuano.`);
}

function validateConfig() {
    for (const acc of ACCOUNTS) {
        if (!acc.token && !acc.channelId) { acc.disabled = true; acc.disabledReason = 'non configurato'; continue; }
        if (!acc.token)     { disable(acc, `TOKEN_${acc.n} mancante.`); continue; }
        if (!acc.channelId) { disable(acc, `CHANNEL_ID_${acc.n} mancante.`); continue; }
        if (!/^\d{17,20}$/.test(acc.channelId)) {
            disable(acc, `CHANNEL_ID_${acc.n} non è un ID valido (deve essere solo numeri, 17-20 cifre).`);
        }
    }
}
// ───────────────────────────────────────────────────────────

// ─── STATO PERSISTENTE ─────────────────────────────────────
function loadState() {
    try {
        if (fs.existsSync(STATE_FILE)) {
            const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
            if (s && s.version === STATE_VERSION && s.accounts) return s;
        }
    } catch (_) { /* file corrotto o vecchio formato: si riparte */ }
    return { version: STATE_VERSION, accounts: {} };
}

function saveState() {
    const state = { version: STATE_VERSION, accounts: {} };
    for (const a of ACCOUNTS) {
        if (a.disabled && a.disabledReason === 'non configurato') continue;
        state.accounts[a.n] = { nextBumpAt: a.nextBumpAt, bumps: a.bumps, fails: a.fails };
    }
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
    client.on('invalidated', () => disable(acc, 'sessione invalidata da Discord (token revocato o account loggato altrove).'));

    for (let attempt = 1; attempt <= LOGIN_RETRIES; attempt++) {
        try {
            log('INFO', acc.label, attempt === 1 ? 'Login...' : `Login, tentativo ${attempt}/${LOGIN_RETRIES}...`);
            await client.login(acc.token);

            // Aspetta che il client sia davvero pronto (max 30s)
            for (let i = 0; i < 60 && !client.readyAt; i++) await sleep(500);
            if (!client.readyAt) log('WARN', acc.label, 'Client non ancora "ready" dopo 30s, continuo comunque.');
            return true;
        } catch (e) {
            const m = e?.message || String(e);
            if (/invalid token|TOKEN_INVALID/i.test(m)) {
                disable(acc, `token non valido (${m}). Rigenera TOKEN_${acc.n}: potrebbe essere stato revocato o copiato male.`);
                return false;
            }
            log('WARN', acc.label, `Login fallito: ${m}`);
            if (attempt < LOGIN_RETRIES) await sleep(5000 * attempt);
        }
    }
    disable(acc, `login fallito dopo ${LOGIN_RETRIES} tentativi.`);
    return false;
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

// Ritorna { type: 'empty' | 'success' | 'cooldown' | 'down' | 'unknown', ms? }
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

// Attende la risposta di Disboard a NOSTRO comando. Gestisce sia messageCreate
// sia messageUpdate (Disboard risponde con "thinking..." e poi modifica il messaggio).
// Se il comando non parte, va chiamato cancel() per non lasciare listener appesi.
function createDisboardWaiter(client, channelId, label) {
    let settled = false, timer = null, resolveFn;
    const promise = new Promise(r => { resolveFn = r; });

    const cleanup = () => {
        clearTimeout(timer);
        client.removeListener('messageCreate', handler);
        client.removeListener('messageUpdate', handler);
    };
    const finish = result => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveFn(result);
    };

    function handler(a, b) {
        const message = b || a; // messageUpdate(old, new) | messageCreate(msg)
        if (!message || message.author?.id !== DISBOARD_ID) return;
        if ((message.channelId || message.channel?.id) !== channelId) return;

        // Ignora le risposte ai comandi di altre persone nello stesso canale
        const interactionUser = message.interaction?.user?.id;
        if (interactionUser && interactionUser !== client.user?.id) return;

        const text = extractText(message);
        const result = classifyDisboard(text);
        if (result.type === 'empty') return; // messaggio "thinking", aspetto l'edit

        log('INFO', label, `Disboard: "${text.replace(/\s+/g, ' ').trim().slice(0, 100)}"`);
        finish(result);
    }

    timer = setTimeout(() => finish({ type: 'timeout' }), DISBOARD_WAIT_MS);
    client.on('messageCreate', handler);
    client.on('messageUpdate', handler);

    return { promise, cancel: () => finish({ type: 'cancelled' }) };
}
// ───────────────────────────────────────────────────────────

// ─── BUMP ──────────────────────────────────────────────────
// NUOVO METODO: invece di channel.sendSlash() (che dipende dall'indice comandi
// della libreria e, se quella richiesta fallisce, restituisce una lista vuota
// nascondendo l'errore), cerco il comando /bump con l'endpoint di ricerca del
// client web e invio io l'interazione. Gli errori di Discord restano visibili.
const CMD_CACHE_MS = 12 * 60 * 60 * 1000;

function makeNonce() {
    // snowflake come quelli generati dal client Discord
    return String((BigInt(Date.now()) - 1420070400000n) << 22n);
}

function describeApiError(e) {
    const status = e?.httpStatus ?? e?.status ?? '';
    const code   = e?.code ?? '';
    return `${status} ${code} ${e?.message || e}`.replace(/\s+/g, ' ').trim();
}

async function findBumpCommand(client, channel) {
    const isBump = c => c && c.name === 'bump' && c.application_id === DISBOARD_ID;
    const errors = [];

    // 1) ricerca per canale (stesso endpoint del client web)
    for (const withApp of [true, false]) {
        try {
            const query = { type: 1, query: 'bump', limit: 25, include_applications: false };
            if (withApp) query.application_id = DISBOARD_ID;
            const data = await client.api.channels[channel.id]['application-commands'].search.get({ query });
            const list = data?.application_commands || [];
            const cmd = list.find(isBump);
            if (cmd) return cmd;
            errors.push(`search${withApp ? '+app' : ''}: ${list.length} risultati, nessun /bump di Disboard`);
        } catch (e) {
            errors.push(`search${withApp ? '+app' : ''}: ${describeApiError(e)}`);
        }
    }

    // 2) indice comandi del server
    if (channel.guild?.id) {
        try {
            const data = await client.api.guilds[channel.guild.id]['application-command-index'].get();
            const list = data?.application_commands || [];
            const cmd = list.find(isBump);
            if (cmd) return cmd;
            errors.push(`index: ${list.length} comandi, nessun /bump di Disboard`);
        } catch (e) {
            errors.push(`index: ${describeApiError(e)}`);
        }
    }

    throw new Error(`COMANDO_NON_TROVATO — ${errors.join(' | ')}`);
}

async function postInteraction(client, channel, cmd) {
    const sessionId = client.sessionId
        || client.ws?.shards?.first?.()?.sessionId
        || client.ws?.shards?.get?.(0)?.sessionId;
    if (!sessionId) throw new Error('session_id del gateway non disponibile (client non pronto?)');

    const payload = {
        type: 2, // APPLICATION_COMMAND
        application_id: cmd.application_id,
        guild_id: channel.guild?.id,
        channel_id: channel.id,
        session_id: sessionId,
        data: {
            version: cmd.version,
            id: cmd.id,
            name: cmd.name,
            type: cmd.type ?? 1,
            options: [],
            application_command: cmd,
            attachments: [],
        },
        nonce: makeNonce(),
        analytics_location: 'slash_ui',
    };

    // "data" e "body": a seconda della versione della libreria l'una o l'altra viene usata
    await client.api.interactions.post({ data: payload, body: payload, useFormDataPayloadJSON: true });
}

async function sendBumpCommand(acc, channel) {
    const client = acc.client;

    // Comando in cache (id/version non cambiano di solito) per fare meno richieste
    let cmd = (acc.bumpCmd && Date.now() - acc.bumpCmdAt < CMD_CACHE_MS) ? acc.bumpCmd : null;
    let findErr = null;
    if (!cmd) {
        try {
            cmd = await findBumpCommand(client, channel);
            acc.bumpCmd = cmd;
            acc.bumpCmdAt = Date.now();
        } catch (e) { findErr = e; }
    }

    if (cmd) {
        try {
            await postInteraction(client, channel, cmd);
        } catch (e) {
            acc.bumpCmd = null; // forza una nuova ricerca al prossimo tentativo
            throw e;            // niente fallback qui: rischierei un doppio invio
        }
        return;
    }

    // Ultima spiaggia: metodo della libreria (solo se il comando non è stato proprio trovato)
    try {
        await channel.sendSlash(DISBOARD_ID, 'bump');
    } catch (e2) {
        throw new Error(`${findErr.message} | sendSlash: ${e2.message}`);
    }
}

// Ritorna { status: 'success' | 'cooldown' | 'retry' | 'fatal', ms?, reason? }
function classifySendError(acc, e) {
    const m = e?.message || String(e);

    // Discord risponde così quando l'app (Disboard) non è nel server del canale
    if (/COMANDO_NON_TROVATO|Bot\/Application doesn't exist|Could not find a valid command/i.test(m)) {
        acc.unknownCmdStreak++;
        if (acc.unknownCmdStreak >= UNKNOWN_CMD_LIMIT) {
            return {
                status: 'fatal',
                reason: `comando /bump di Disboard non trovato da ${UNKNOWN_CMD_LIMIT} tentativi consecutivi ` +
                        `(dettaglio dell'errore Discord nelle righe "Errore bump" sopra).`,
            };
        }
        return { status: 'retry', reason: m };
    }
    if (/captcha/i.test(m))                                        return { status: 'retry', reason: `Discord chiede un captcha (${m})` };
    if (/Missing Permissions|Missing Access|50001|50013/i.test(m)) return { status: 'fatal', reason: `permessi insufficienti nel canale (${m}).` };
    if (/Unknown Channel|10003/i.test(m))                          return { status: 'fatal', reason: `canale non trovato (${m}). Controlla CHANNEL_ID_${acc.n}.` };
    if (/\b401\b|invalid token/i.test(m))                          return { status: 'fatal', reason: `token scaduto/revocato (${m}).` };
    if (/cooldown|wait/i.test(m))                                  return { status: 'cooldown', ms: parseDurationMs(m.toLowerCase()) };
    return { status: 'retry', reason: m };
}

async function doBump(acc) {
    const client = acc.client;

    let channel;
    try {
        channel = client.channels.cache.get(acc.channelId) || await client.channels.fetch(acc.channelId);
    } catch (e) {
        log('ERROR', acc.label, `Fetch canale fallito: ${e.message}`);
        return classifySendError(acc, e);
    }
    if (!channel) return { status: 'fatal', reason: `canale ${acc.channelId} non trovato.` };

    log('BUMP', acc.label, `Eseguo /bump in #${channel.name} (${channel.guild?.name})...`);

    // Il listener parte PRIMA del comando, e viene cancellato se il comando fallisce
    const waiter = createDisboardWaiter(client, acc.channelId, acc.label);
    try {
        await sendBumpCommand(acc, channel);
    } catch (e) {
        waiter.cancel();
        log('ERROR', acc.label, `Errore bump: ${e.message}`);
        return classifySendError(acc, e);
    }
    acc.unknownCmdStreak = 0;

    const res = await waiter.promise;
    switch (res.type) {
        case 'success':
            return { status: 'success' };
        case 'cooldown':
            return { status: 'cooldown', ms: res.ms };
        case 'timeout':
            log('WARN', acc.label, `Nessuna risposta da Disboard in ${DISBOARD_WAIT_MS / 1000}s: bump NON confermato.`);
            return { status: 'retry', reason: 'nessuna risposta' };
        case 'down':
            log('WARN', acc.label, 'Disboard sembra avere problemi, riprovo più tardi.');
            return { status: 'retry', reason: 'Disboard error' };
        default:
            log('WARN', acc.label, 'Risposta di Disboard non riconosciuta: bump NON confermato.');
            return { status: 'retry', reason: 'risposta non riconosciuta' };
    }
}

// Aggiorna contatori e calcola il prossimo bump
function scheduleAfter(acc, result) {
    const now = Date.now();

    switch (result.status) {
        case 'success': {
            acc.failStreak = 0;
            acc.bumps++;
            const delay = acc.extra
                ? randInt(EXTRA_MIN_MS, EXTRA_MAX_MS)
                : BUMP_INTERVAL_MS + randInt(0, JITTER_MAX_MS);
            acc.nextBumpAt = now + delay;
            log('OK', acc.label, `Bump #${acc.bumps} confermato!`);
            break;
        }
        case 'cooldown': {
            // Il cooldown reale di Disboard decide quando riprovare (se sconosciuto: 15 min)
            acc.failStreak = 0;
            const base = result.ms ?? 15 * 60 * 1000;
            acc.nextBumpAt = now + base + randInt(30 * 1000, 5 * 60 * 1000);
            log('WARN', acc.label, `Cooldown attivo${result.ms ? ` (${formatTime(result.ms)})` : ''}, riprovo dopo.`);
            break;
        }
        default: { // retry
            acc.failStreak++;
            acc.fails++;
            const backoff = Math.min(RETRY_BASE_MS * 2 ** (acc.failStreak - 1), RETRY_MAX_MS);
            acc.nextBumpAt = now + backoff + randInt(0, 30 * 1000);
            log('ERROR', acc.label, `Bump fallito (${result.reason || 'errore'}) — tentativo ${acc.failStreak}, backoff ${formatTime(backoff)}.`);
        }
    }
}

async function runAccount(acc) {
    while (!acc.disabled) {
        const wait = acc.nextBumpAt - Date.now();
        if (wait > 0) {
            log('WAIT', acc.label, `Prossimo bump tra ${formatTime(wait)} (alle ${formatAt(acc.nextBumpAt)})`);
            await sleep(wait);
            if (acc.disabled) break;
        }

        let result;
        try {
            result = await doBump(acc);
        } catch (e) {
            result = { status: 'retry', reason: e?.message || String(e) };
        }

        if (result.status === 'fatal') {
            disable(acc, result.reason);
            break;
        }
        scheduleAfter(acc, result);
        saveState();
    }
}
// ───────────────────────────────────────────────────────────

// ─── AVVIO ─────────────────────────────────────────────────
function scheduleInitial(active) {
    const state = loadState();
    const now = Date.now();
    let mainPos = 0;

    for (const acc of active) {
        const saved = state.accounts[acc.n];
        if (saved) { acc.bumps = saved.bumps || 0; acc.fails = saved.fails || 0; }

        const pos = acc.extra ? 0 : mainPos++;
        const savedAt = saved?.nextBumpAt;

        if (BUMP_NOW.includes(acc.n)) {
            acc.nextBumpAt = now + 3_000;
        } else if (savedAt && savedAt > now) {
            acc.nextBumpAt = savedAt;                                       // resume dopo redeploy
        } else if (savedAt) {
            acc.nextBumpAt = now + 10_000 + pos * 60_000 + randInt(0, 30_000); // scaduto mentre ero spento
        } else if (acc.extra) {
            acc.nextBumpAt = now + randInt(EXTRA_START_MIN_MS, EXTRA_START_MAX_MS);
        } else {
            acc.nextBumpAt = now + pos * STAGGER_MS + randInt(5_000, JITTER_MAX_MS);
        }
    }
    saveState();
}

function printStats() {
    log('INFO', 'SISTEMA', '─── STATS ───');
    for (const a of ACCOUNTS) {
        if (a.disabled && a.disabledReason === 'non configurato') continue;
        log('INFO', a.label, `✅ ${a.bumps} bumps | ❌ ${a.fails} falliti${a.disabled ? ' | ⛔ DISABILITATO' : ''}`);
    }
}

function shutdown(signal) {
    log('INFO', 'SISTEMA', `${signal} ricevuto, salvo lo stato e chiudo.`);
    saveState();
    for (const a of ACCOUNTS) { try { a.client?.destroy(); } catch (_) {} }
    process.exit(0);
}

async function main() {
    validateConfig();
    if (BUMP_NOW.length) {
        ACCOUNTS.forEach(a => { if (!BUMP_NOW.includes(a.n) && !a.disabled) { a.disabled = true; a.disabledReason = 'non configurato'; } });
        log('INFO', 'SISTEMA', `MODALITA' TEST: bump immediato solo per account ${BUMP_NOW.join(', ')}`);
    }

    const configured = ACCOUNTS.filter(a => !a.disabled);
    const mains = configured.filter(a => !a.extra).length;
    const extras = configured.length - mains;

    log('INFO', 'SISTEMA', '═══════════════════════════════════════');
    log('INFO', 'SISTEMA', '   DISBOARD AUTO BUMPER AVVIATO');
    log('INFO', 'SISTEMA', `   Account principali: ${mains} (ogni ${formatTime(STAGGER_MS)} uno)`);
    log('INFO', 'SISTEMA', `   Account extra: ${extras}`);
    log('INFO', 'SISTEMA', '   Conferma reale di Disboard: ON');
    log('INFO', 'SISTEMA', '═══════════════════════════════════════');

    if (configured.length === 0) {
        log('ERROR', 'SISTEMA', 'Nessun account configurato: imposta TOKEN_n e CHANNEL_ID_n.');
        process.exit(1);
    }

    for (const acc of configured) {
        await loginAccount(acc);
        await sleep(3000);
    }

    const active = ACCOUNTS.filter(a => !a.disabled);
    log('INFO', 'SISTEMA', `${active.length}/${configured.length} account connessi.`);
    if (active.length === 0) {
        log('ERROR', 'SISTEMA', 'Nessun account è riuscito a connettersi — arresto.');
        process.exit(1);
    }

    scheduleInitial(active);
    setInterval(printStats, 60 * 60 * 1000).unref();
    active.forEach(acc => runAccount(acc));
}
// ───────────────────────────────────────────────────────────

if (require.main === module) {
    process.on('unhandledRejection', e => console.error('❌ Rejection:', e?.stack || e));
    process.on('uncaughtException',  e => console.error('❌ Exception:', e?.stack || e));
    process.on('SIGINT',  () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    main();
}

module.exports = { classifyDisboard, parseDurationMs, cleanEnv, createDisboardWaiter, doBump, scheduleAfter, classifySendError, ACCOUNTS };
