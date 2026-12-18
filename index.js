'use strict';

// ============================================================
//  DISBOARD AUTO BUMPER - 4 SERVER IN CICLO + 1 EXTRA
//  - Ciclo principale su 4 account: 30 min, 2h per server
//  - Account 5 fuori ciclo: intervallo 2h30-2h45
//  - Delay randomico 0-10 min prima di ogni bump
//  - Verifica risposta reale di Disboard dopo ogni bump
//  - Retry automatico su errori
// ============================================================

const { Client } = require('discord.js-selfbot-v13');
const fs = require('fs');

// ─── CONFIG ────────────────────────────────────────────────
const ACCOUNTS = [
    { token: process.env.TOKEN_1, channelId: process.env.CHANNEL_ID_1, label: 'Account 1' },
    { token: process.env.TOKEN_2, channelId: process.env.CHANNEL_ID_2, label: 'Account 2' },
    { token: process.env.TOKEN_3, channelId: process.env.CHANNEL_ID_3, label: 'Account 3' },
    { token: process.env.TOKEN_4, channelId: process.env.CHANNEL_ID_4, label: 'Account 4' },
    { token: process.env.TOKEN_5, channelId: process.env.CHANNEL_ID_5, label: 'Account 5' },
];

// Gli ultimi N account sono extra, fuori dal ciclo principale.
const MAIN_COUNT = Math.max(1, ACCOUNTS.length - 1);
const HAS_EXTRA  = ACCOUNTS.length > MAIN_COUNT;

const DISBOARD_ID        = '302050872383242240';
const BUMP_COMMAND_ID    = '947088344167366698';
const INTERVAL_MS        = 30 * 60 * 1000;
const PRE_MAX_MS         = 10 * 60 * 1000;
const EXTRA_MIN_MS       = 150 * 60 * 1000;
const EXTRA_MAX_MS       = 165 * 60 * 1000;
const EXTRA_START_MIN_MS = 60 * 60 * 1000;
const EXTRA_START_MAX_MS = 120 * 60 * 1000;
const MAX_RETRIES        = 5;
const RETRY_DELAY_MS     = 30 * 1000;
const DISBOARD_WAIT_MS   = 10 * 1000; // attesa risposta Disboard
const STATE_FILE         = './bump_state.json';
// ───────────────────────────────────────────────────────────

// ─── UTILITIES ─────────────────────────────────────────────
function log(level, label, msg) {
    const time  = new Date().toLocaleString('it-IT', { timeZone: 'Europe/Rome' });
    const icons = { INFO: '📋', OK: '✅', WARN: '⚠️ ', ERROR: '❌', WAIT: '⏳', BUMP: '🚀' };
    console.log(`[${time}] ${icons[level] || '•'} [${level}] [${label}] ${msg}`);
}

function randInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function preBumpDelay()  { return randInt(0, PRE_MAX_MS); }
function extraInterval() { return randInt(EXTRA_MIN_MS, EXTRA_MAX_MS); }

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function formatTime(ms) {
    const s = Math.floor(ms / 1000);
    return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ${s % 60}s`;
}

async function waitPre(label) {
    const pre = preBumpDelay();
    if (pre > 0) {
        log('WAIT', label, `Delay randomico ${formatTime(pre)} prima del bump`);
        await sleep(pre);
    }
}
// ───────────────────────────────────────────────────────────

// ─── VALIDAZIONE ───────────────────────────────────────────
ACCOUNTS.forEach((acc, i) => {
    if (!acc.token)     { console.error(`❌ TOKEN_${i+1} mancante!`);      process.exit(1); }
    if (!acc.channelId) { console.error(`❌ CHANNEL_ID_${i+1} mancante!`); process.exit(1); }
});
// ───────────────────────────────────────────────────────────

// ─── STATS ─────────────────────────────────────────────────
const stats = ACCOUNTS.map(a => ({ label: a.label, bumps: 0, fails: 0 }));
// Account disabilitati per errore fatale (token scaduto, no permessi, ecc.)
// Non uccidono più l'intero processo — vengono solo saltati.
const disabled = ACCOUNTS.map(() => false);
// ───────────────────────────────────────────────────────────

// ─── STATO PERSISTENTE (resume dopo redeploy) ──────────────
function loadState() {
    try {
        if (fs.existsSync(STATE_FILE)) return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    } catch (e) { /* ignore */ }
    return { cycle: 0, nextIndex: 0, lastBumpAt: null };
}

function saveState(state) {
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); }
    catch (e) { log('WARN', 'SISTEMA', `Stato non salvato: ${e.message}`); }
}
// ───────────────────────────────────────────────────────────

// ─── CREA CLIENT ───────────────────────────────────────────
const clients = ACCOUNTS.map(acc => {
    const client = new Client({ checkUpdate: false });
    client.on('ready', () => log('OK',    acc.label, `Connesso come ${client.user.tag}`));
    client.on('error', e  => log('ERROR', acc.label, `Errore client: ${e.message}`));
    client.on('warn',  m  => log('WARN',  acc.label, m));
    return client;
});
// ───────────────────────────────────────────────────────────

// ─── LOGIN ─────────────────────────────────────────────────
async function loginAll() {
    let anyConnected = false;

    for (let i = 0; i < ACCOUNTS.length; i++) {
        try {
            log('INFO', ACCOUNTS[i].label, 'Login...');
            await clients[i].login(ACCOUNTS[i].token);
            await sleep(3000);
            anyConnected = true;
        } catch (e) {
            // Non killa più l'intero processo — disabilita solo questo account
            log('ERROR', ACCOUNTS[i].label, `Login fallito: ${e.message} — account disabilitato, gli altri continuano.`);
            disabled[i] = true;
        }
    }

    if (!anyConnected) {
        log('ERROR', 'SISTEMA', 'Nessun account è riuscito a connettersi — arresto.');
        process.exit(1);
    }

    const connectedCount = ACCOUNTS.length - disabled.filter(Boolean).length;
    log('INFO', 'SISTEMA', `✅ ${connectedCount}/${ACCOUNTS.length} account connessi!`);
}
// ───────────────────────────────────────────────────────────

// ─── ASPETTA RISPOSTA DISBOARD ──────────────────────────────
async function caricaComandiDisboard(channel) {
    const client = channel.client;
    if (!channel.guild) throw new Error('Il canale non appartiene a un server.');

    async function caricaIndice(richiesta) {
        for (let tentativo = 0; tentativo < 4; tentativo++) {
            const data = await richiesta();
            if (data && Array.isArray(data.application_commands)) {
                return {
                    application_commands: data.application_commands,
                    applications: Array.isArray(data.applications) ? data.applications : [],
                };
            }
            if (tentativo < 3) await sleep(5000);
        }
        throw new Error('Indice dei comandi non disponibile dopo 4 tentativi.');
    }

    const risultati = await Promise.allSettled([
        caricaIndice(() => client.api.guilds[channel.guild.id]['application-command-index'].get()),
        caricaIndice(() => client.api.users['@me']['application-command-index'].get()),
    ]);
    // Segnala separatamente i due endpoint senza stampare credenziali o risposte.
    const descriviRisultato = r => {
        if (r.status === 'fulfilled') return 'OK';
        const status = r.reason?.httpStatus;
        const codice = r.reason?.code;
        return `HTTP ${Number.isInteger(status) ? status : 'sconosciuto'}, codice ${Number.isInteger(codice) ? codice : 'sconosciuto'}`;
    };
    const dettaglio = `server: ${descriviRisultato(risultati[0])}; account: ${descriviRisultato(risultati[1])}`;
    const erroreAutorizzazione = risultati.some(r => r.status === 'rejected' && r.reason?.httpStatus === 401);
    const erroreRicerca = messaggio => {
        const errore = new Error(`${messaggio} (${dettaglio}).`);
        errore.autorizzazione = erroreAutorizzazione;
        return errore;
    };
    const indici = risultati.filter(r => r.status === 'fulfilled').map(r => r.value);
    if (!indici.length) {
        throw erroreRicerca('Ricerca comandi fallita');
    }

    const commands = indici.flatMap(i => i.application_commands);
    const applications = indici.flatMap(i => i.applications);
    let app = applications.find(a => a.id === DISBOARD_ID || a.bot_id === DISBOARD_ID);
    const comando = commands.find(c => c.id === BUMP_COMMAND_ID &&
        (c.application_id === DISBOARD_ID || (app && c.application_id === app.id)));

    // Se manca la voce applicazione, ricostruiscila solo per l'ID Disboard noto.
    if (!app && comando && comando.application_id === DISBOARD_ID) {
        app = { id: DISBOARD_ID, bot_id: DISBOARD_ID };
    }
    if (!app || !comando) {
        throw erroreRicerca(`Comando Disboard ${BUMP_COMMAND_ID} non presente negli indici disponibili`);
    }
    if (typeof comando.version !== 'string' || !comando.version ||
        comando.type !== 1 || !(comando.name_default || comando.name)) {
        throw erroreRicerca(`Dati incompleti per il comando ${BUMP_COMMAND_ID}`);
    }
    // Limita la ricerca della libreria al solo comando identificato.
    return { applications: [app], application_commands: [comando] };
}

function waitForDisboardResponse(client, channelId, label) {
    let timer;
    let handler;
    const cancel = () => {
        clearTimeout(timer);
        if (handler) client.removeListener('messageCreate', handler);
    };
    const promise = new Promise(resolve => {
        timer = setTimeout(() => {
            cancel();
            log('WARN', label, 'Nessuna risposta da Disboard: risultato non confermato.');
            resolve({ confirmed: false, cooldown: false });
        }, DISBOARD_WAIT_MS);

        handler = message => {
            if (message.author.id !== DISBOARD_ID || message.channel.id !== channelId) return;
            const utente = message.interaction?.user?.id ?? message.interactionMetadata?.user?.id;
            if (utente && utente !== client.user?.id) return;
            cancel();
            const embed = message.embeds?.[0];
            const testo = [message.content || '', embed?.description || '', embed?.title || '',
                ...(embed?.fields?.map(f => `${f.name} ${f.value}`) || [])].join(' ').toLowerCase();
            log('INFO', label, `Disboard: "${(embed?.description || embed?.title || message.content || '').slice(0, 100)}"`);
            if (/\b(wait|cooldown|aspetta)\b/.test(testo) || /\d+\s*(minute|minut|min)\b/.test(testo)) {
                resolve({ confirmed: false, cooldown: true });
            } else if (testo.includes('bump done') || testo.includes('successfully bumped') ||
                       testo.includes('server bumped') || testo.includes('bump effettuato') ||
                       testo.includes('👍')) {
                resolve({ confirmed: true, cooldown: false });
            } else {
                log('WARN', label, 'Risposta non riconosciuta: risultato non confermato.');
                resolve({ confirmed: false, cooldown: false });
            }
        };
        client.on('messageCreate', handler);
    });
    return { promise, cancel };
}

async function doBump(i) {
    const acc = ACCOUNTS[i], client = clients[i], stat = stats[i];
    let channel = client.channels.cache.get(acc.channelId);
    if (!channel) {
        try { channel = await client.channels.fetch(acc.channelId); }
        catch (e) {
            log('ERROR', acc.label, `Fetch canale fallito: ${e.message}`);
            return { success: false, fatal: false };
        }
    }
    if (!channel) {
        log('ERROR', acc.label, 'Canale non trovato!');
        return { success: false, fatal: true };
    }

    let indice;
    try {
        indice = await caricaComandiDisboard(channel);
    } catch (e) {
        log('ERROR', acc.label, `Ricerca /bump: ${e.message}`);
        if (e.autorizzazione) {
            stat.fails++;
            log('WARN', acc.label, 'HTTP 401: interrompo i tentativi per questo ciclo.');
            return { success: false, fatal: false, skip: true };
        }
        return { success: false, fatal: false };
    }

    log('BUMP', acc.label, `Eseguo /bump in #${channel.name} (${channel.guild?.name})...`);
    const risposta = waitForDisboardResponse(client, acc.channelId, acc.label);
    const avevaMetodoProprio = Object.hasOwn(channel, 'searchInteraction');
    const metodoOriginale = channel.searchInteraction;
    try {
        // sendSlash usa l'indice già controllato, senza cercarlo una seconda volta.
        channel.searchInteraction = async () => indice;
        const comando = indice.application_commands[0];
        await channel.sendSlash(DISBOARD_ID, comando.name_default || comando.name);
    } catch (e) {
        risposta.cancel();
        log('ERROR', acc.label, `Invio /bump fallito: ${e.message}`);
        // L'invio potrebbe essere avvenuto: evita un secondo bump immediato.
        stat.fails++;
        return { success: false, fatal: false, skip: true };
    } finally {
        if (avevaMetodoProprio) channel.searchInteraction = metodoOriginale;
        else delete channel.searchInteraction;
    }

    const response = await risposta.promise;
    if (response.cooldown) {
        stat.fails++;
        log('WARN', acc.label, 'Cooldown attivo.');
        return { success: false, fatal: false, skip: true };
    }
    if (!response.confirmed) {
        stat.fails++;
        return { success: false, fatal: false, skip: true };
    }
    stat.bumps++;
    log('OK', acc.label, `Bump #${stat.bumps} confermato! (${new Date().toLocaleString('it-IT')})`);
    return { success: true, fatal: false };
}

async function bumpWithRetry(i) {
    if (disabled[i]) return;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        if (attempt > 1) {
            log('WARN', ACCOUNTS[i].label, `Tentativo ${attempt}/${MAX_RETRIES}...`);
            await sleep(RETRY_DELAY_MS);
        }
        const { success, fatal, skip } = await doBump(i);
        if (success) return;
        if (fatal) {
            disabled[i] = true;
            log('ERROR', ACCOUNTS[i].label, 'Account disabilitato per errore fatale.');
            return;
        }
        if (skip) {
            log('WARN', ACCOUNTS[i].label, 'Salto questo ciclo.');
            return;
        }
    }
    stats[i].fails++;
    log('ERROR', ACCOUNTS[i].label, `Bump fallito dopo ${MAX_RETRIES} tentativi.`);
}
// ───────────────────────────────────────────────────────────

// ─── CICLO PRINCIPALE (solo i primi MAIN_COUNT) ─────────────
async function mainLoop() {
    // Carica stato — resume dopo redeploy
    const state = loadState();
    let { cycle, nextIndex } = state;

    if (state.lastBumpAt !== null) {
        const elapsed   = Date.now() - state.lastBumpAt;
        const remaining = INTERVAL_MS - elapsed;
        if (remaining > 5000) {
            log('INFO', 'SISTEMA', `♻️  Ripresa dopo redeploy — ciclo #${cycle}, prossimo: ${ACCOUNTS[nextIndex]?.label || 'Account 1'}`);
            log('WAIT', 'SISTEMA', `Aspetto ${formatTime(remaining)} prima del prossimo bump...`);
            await sleep(remaining);
        } else {
            log('INFO', 'SISTEMA', '♻️  Ripresa dopo redeploy — intervallo già scaduto, bump immediato.');
        }
    } else {
        await sleep(5000);
    }

    while (true) {
        if (nextIndex === 0) {
            cycle++;
            log('INFO', 'SISTEMA', `─── CICLO #${cycle} ───`);
        }

        for (let i = nextIndex; i < MAIN_COUNT; i++) {
            await waitPre(ACCOUNTS[i].label);
            await bumpWithRetry(i);

            const nextIdx = (i + 1) % MAIN_COUNT;
            saveState({ cycle, nextIndex: nextIdx, lastBumpAt: Date.now() });

            const nextLbl = ACCOUNTS[nextIdx].label;
            const nextAt  = new Date(Date.now() + INTERVAL_MS).toLocaleString('it-IT', { timeZone: 'Europe/Rome' });
            log('WAIT', 'SISTEMA', `Prossimo bump (${nextLbl}) tra ${formatTime(INTERVAL_MS)} (alle ${nextAt})`);
            await sleep(INTERVAL_MS);
        }

        nextIndex = 0;

        log('INFO', 'SISTEMA', '─── STATS ───');
        stats.forEach((s, idx) => log('INFO', s.label, `✅ ${s.bumps} bumps | ❌ ${s.fails} falliti${disabled[idx] ? ' | ⛔ DISABILITATO' : ''}`));
    }
}
// ───────────────────────────────────────────────────────────

// ─── LOOP EXTRA (fuori ciclo) ──────────────────────────────
async function extraLoop(i) {
    const acc = ACCOUNTS[i];
    const startIn = randInt(EXTRA_START_MIN_MS, EXTRA_START_MAX_MS);

    log('INFO', acc.label, `Extra fuori ciclo — primo bump tra ${formatTime(startIn)}`);
    await sleep(startIn);

    while (true) {
        await waitPre(acc.label);
        await bumpWithRetry(i);

        const delay  = extraInterval();
        const nextAt = new Date(Date.now() + delay).toLocaleString('it-IT', { timeZone: 'Europe/Rome' });
        log('WAIT', acc.label, `Prossimo bump extra tra ${formatTime(delay)} (alle ${nextAt})`);
        await sleep(delay);
    }
}
// ───────────────────────────────────────────────────────────

// ─── AVVIO ─────────────────────────────────────────────────
async function main() {
    log('INFO', 'SISTEMA', '═══════════════════════════════════════');
    log('INFO', 'SISTEMA', '   DISBOARD AUTO BUMPER AVVIATO       ');
    log('INFO', 'SISTEMA', `   Ciclo principale: ${MAIN_COUNT} server       `);
    log('INFO', 'SISTEMA', '   Intervallo ciclo: 30 minuti        ');
    log('INFO', 'SISTEMA', '   Delay randomico 0-10 min: ON       ');
    log('INFO', 'SISTEMA', '   Verifica risposta Disboard: ON     ');
    if (HAS_EXTRA) log('INFO', 'SISTEMA', '   Account extra fuori ciclo: 2h30+   ');
    log('INFO', 'SISTEMA', '═══════════════════════════════════════');

    await loginAll();

    if (HAS_EXTRA) {
        extraLoop(ACCOUNTS.length - 1);
    }
    await mainLoop();
}
// ───────────────────────────────────────────────────────────

process.on('unhandledRejection', e => console.error('❌ Rejection:', e?.message));
process.on('uncaughtException',  e => console.error('❌ Exception:', e?.message));

main();
