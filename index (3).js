// Avvio Node del metodo discord.py-self usato da dodoro.
'use strict';

const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, delimiter } = require('node:path');

const PYTHON_SOURCE = "import asyncio\nimport json\nimport os\nimport random\nimport time\nfrom dataclasses import dataclass, field\nfrom datetime import datetime\nfrom pathlib import Path\nfrom zoneinfo import ZoneInfo\n\nimport discord\n\nDISBOARD_ID = 302050872383242240\nMAIN_COUNT = 4\nINTERVAL = 30 * 60\nPRE_MAX = 10 * 60\nEXTRA_START = (60 * 60, 120 * 60)\nEXTRA_INTERVAL = (150 * 60, 165 * 60)\nMAX_RETRIES = 5\nRETRY_DELAY = 30\nRESPONSE_TIMEOUT = 10\nSTATE_FILE = Path('bump_state.json')\n\n\ndef log(level, label, message):\n    now = datetime.now(ZoneInfo('Europe/Rome')).strftime('%d/%m/%Y, %H:%M:%S')\n    icons = {'INFO': '\ud83d\udccb', 'OK': '\u2705', 'WARN': '\u26a0\ufe0f', 'ERROR': '\u274c', 'WAIT': '\u23f3', 'BUMP': '\ud83d\ude80'}\n    print(f'[{now}] {icons.get(level, \"\u2022\")} [{level}] [{label}] {message}', flush=True)\n\n\ndef format_time(seconds):\n    seconds = max(0, int(seconds))\n    return f'{seconds // 3600}h {(seconds % 3600) // 60}m {seconds % 60}s'\n\n\n@dataclass\nclass Account:\n    label: str\n    token: str = field(repr=False)\n    channel_id: int\n    client: object = None\n    connection: object = None\n    disabled: bool = False\n    bumps: int = 0\n    fails: int = 0\n\n\ndef load_accounts():\n    accounts = []\n    for number in range(1, 6):\n        token = os.getenv(f'TOKEN_{number}')\n        channel = os.getenv(f'CHANNEL_ID_{number}')\n        if not token:\n            raise ValueError(f'TOKEN_{number} mancante')\n        if not channel or not channel.isdecimal():\n            raise ValueError(f'CHANNEL_ID_{number} mancante o non numerico')\n        accounts.append(Account(f'Account {number}', token, int(channel)))\n    return accounts\n\n\ndef load_state():\n    try:\n        state = json.loads(STATE_FILE.read_text(encoding='utf-8'))\n        if not isinstance(state.get('nextIndex'), int) or not 0 <= state['nextIndex'] < MAIN_COUNT:\n            raise ValueError('indice non valido')\n        if not isinstance(state.get('cycle'), int):\n            raise ValueError('ciclo non valido')\n        if state.get('lastBumpAt') is not None and not isinstance(state['lastBumpAt'], (int, float)):\n            raise ValueError('data non valida')\n        state.setdefault('lastBumpAt', None)\n        return state\n    except (OSError, ValueError, TypeError, AttributeError):\n        return {'cycle': 0, 'nextIndex': 0, 'lastBumpAt': None}\n\n\ndef save_state(cycle, next_index):\n    state = {'cycle': cycle, 'nextIndex': next_index, 'lastBumpAt': int(time.time() * 1000)}\n    try:\n        STATE_FILE.write_text(json.dumps(state, indent=2), encoding='utf-8')\n    except OSError as exc:\n        log('WARN', 'SISTEMA', f'Stato non salvato: {type(exc).__name__}')\n\n\ndef error_summary(exc):\n    status = getattr(exc, 'status', None)\n    code = getattr(exc, 'code', None)\n    details = []\n    if isinstance(status, int):\n        details.append(f'HTTP {status}')\n    if isinstance(code, int):\n        details.append(f'codice {code}')\n    return f'{type(exc).__name__}' + (f' ({\", \".join(details)})' if details else '')\n\n\nasync def connect_account(account):\n    client = discord.Client()\n    account.client = client\n    try:\n        log('INFO', account.label, 'Login...')\n        await client.login(account.token)\n        account.connection = asyncio.create_task(client.connect(reconnect=True))\n        ready = asyncio.create_task(client.wait_until_ready())\n        try:\n            done, _ = await asyncio.wait((ready, account.connection), timeout=45, return_when=asyncio.FIRST_COMPLETED)\n            if account.connection in done:\n                await account.connection\n                raise RuntimeError('connessione interrotta')\n            if ready not in done:\n                raise TimeoutError('connessione non pronta')\n            await ready\n        finally:\n            if not ready.done():\n                ready.cancel()\n            await asyncio.gather(ready, return_exceptions=True)\n        log('OK', account.label, f'Connesso come {client.user}')\n        return True\n    except Exception as exc:\n        account.disabled = True\n        log('ERROR', account.label, f'Login fallito: {error_summary(exc)} \u2014 account disabilitato.')\n        await client.close()\n        if account.connection:\n            await asyncio.gather(account.connection, return_exceptions=True)\n        return False\n\n\ndef is_disboard_reply(message, account):\n    if getattr(getattr(message, 'author', None), 'id', None) != DISBOARD_ID:\n        return False\n    if getattr(getattr(message, 'channel', None), 'id', None) != account.channel_id:\n        return False\n    interaction = getattr(message, 'interaction', None)\n    user = getattr(interaction, 'user', None)\n    return user is None or getattr(user, 'id', None) == getattr(account.client.user, 'id', None)\n\n\ndef classify_reply(message):\n    parts = [getattr(message, 'content', '') or '']\n    for embed in getattr(message, 'embeds', []):\n        parts.extend([embed.title or '', embed.description or ''])\n        for item in embed.fields:\n            parts.extend([item.name or '', item.value or ''])\n    text = ' '.join(parts).lower()\n    if any(word in text for word in ('wait', 'cooldown', 'aspetta')):\n        return 'cooldown'\n    if any(word in text for word in ('bump done', 'successfully bumped', 'server bumped', 'bump effettuato', '\ud83d\udc4d')):\n        return 'confirmed'\n    return 'unknown'\n\n\nasync def do_bump(account):\n    client = account.client\n    if not client.is_ready():\n        log('WARN', account.label, 'Connessione Discord non pronta.')\n        return 'retry'\n    try:\n        channel = client.get_channel(account.channel_id) or await client.fetch_channel(account.channel_id)\n        # Stesso metodo di dodoro: ricerca per nome e ID dell'applicazione.\n        commands = await channel.application_commands()\n        command = next((cmd for cmd in commands if cmd.name == 'bump' and cmd.application_id == DISBOARD_ID), None)\n        if command is None:\n            log('ERROR', account.label, 'Comando /bump di Disboard non trovato nel canale.')\n            return 'retry'\n    except Exception as exc:\n        log('ERROR', account.label, f'Ricerca /bump fallita: {error_summary(exc)}')\n        if getattr(exc, 'status', None) in (401, 403):\n            account.fails += 1\n            return 'skip'\n        return 'retry'\n\n    log('BUMP', account.label, f'Eseguo /bump in #{channel.name}...')\n    # wait_for registra il listener prima dell'invio; il timer parte dopo l'invio.\n    response = asyncio.create_task(client.wait_for('message', check=lambda msg: is_disboard_reply(msg, account)))\n    try:\n        # Avvia il waiter prima dell'invio, cos\u00ec la cancellazione libera il listener.\n        await asyncio.sleep(0)\n        interaction = await command()\n        if getattr(interaction, 'successful', None) is False:\n            raise RuntimeError('interazione rifiutata')\n    except asyncio.CancelledError:\n        response.cancel()\n        await asyncio.gather(response, return_exceptions=True)\n        raise\n    except Exception as exc:\n        response.cancel()\n        await asyncio.gather(response, return_exceptions=True)\n        log('ERROR', account.label, f'Invio /bump fallito: {error_summary(exc)}')\n        account.fails += 1\n        return 'skip'  # L'invio potrebbe essere gi\u00e0 avvenuto.\n\n    try:\n        message = await asyncio.wait_for(response, timeout=RESPONSE_TIMEOUT)\n    except asyncio.TimeoutError:\n        log('WARN', account.label, 'Nessuna risposta da Disboard: risultato non confermato.')\n        account.fails += 1\n        return 'skip'\n\n    message_interaction = getattr(message, 'interaction', None)\n    message_interaction_id = getattr(message_interaction, 'id', None)\n    if message_interaction_id is not None and message_interaction_id != getattr(interaction, 'id', None):\n        log('WARN', account.label, 'Risposta riferita a un\u2019altra interazione: risultato non confermato.')\n        account.fails += 1\n        return 'skip'\n\n    result = classify_reply(message)\n    if result == 'confirmed':\n        account.bumps += 1\n        log('OK', account.label, f'Bump #{account.bumps} confermato!')\n        return 'success'\n    account.fails += 1\n    log('WARN', account.label, 'Cooldown attivo.' if result == 'cooldown' else 'Risposta non riconosciuta: risultato non confermato.')\n    return 'skip'\n\n\nasync def bump_with_retry(account):\n    if account.disabled:\n        return\n    for attempt in range(1, MAX_RETRIES + 1):\n        if attempt > 1:\n            log('WARN', account.label, f'Tentativo {attempt}/{MAX_RETRIES}...')\n            await asyncio.sleep(RETRY_DELAY)\n        result = await do_bump(account)\n        if result in ('success', 'skip'):\n            return\n    account.fails += 1\n    log('ERROR', account.label, f'Bump fallito dopo {MAX_RETRIES} tentativi.')\n\n\nasync def wait_pre(account):\n    delay = random.randint(0, PRE_MAX)\n    if delay:\n        log('WAIT', account.label, f'Delay randomico {format_time(delay)} prima del bump')\n        await asyncio.sleep(delay)\n\n\nasync def main_loop(accounts):\n    state = load_state()\n    cycle, next_index = state['cycle'], state['nextIndex']\n    if state['lastBumpAt'] is not None:\n        remaining = INTERVAL - (time.time() - state['lastBumpAt'] / 1000)\n        if remaining > 5:\n            log('WAIT', 'SISTEMA', f'Ripresa dopo redeploy \u2014 aspetto {format_time(remaining)}.')\n            await asyncio.sleep(remaining)\n    else:\n        await asyncio.sleep(5)\n\n    while True:\n        if next_index == 0:\n            cycle += 1\n            log('INFO', 'SISTEMA', f'\u2500\u2500\u2500 CICLO #{cycle} \u2500\u2500\u2500')\n        for i in range(next_index, MAIN_COUNT):\n            await wait_pre(accounts[i])\n            await bump_with_retry(accounts[i])\n            next_idx = (i + 1) % MAIN_COUNT\n            save_state(cycle, next_idx)\n            log('WAIT', 'SISTEMA', f'Prossimo bump ({accounts[next_idx].label}) tra {format_time(INTERVAL)}.')\n            await asyncio.sleep(INTERVAL)\n        next_index = 0\n        for account in accounts:\n            log('INFO', account.label, f'\u2705 {account.bumps} bumps | \u274c {account.fails} falliti' + (' | \u26d4 DISABILITATO' if account.disabled else ''))\n\n\nasync def extra_loop(account):\n    delay = random.randint(*EXTRA_START)\n    log('INFO', account.label, f'Extra fuori ciclo \u2014 primo bump tra {format_time(delay)}')\n    await asyncio.sleep(delay)\n    while True:\n        await wait_pre(account)\n        await bump_with_retry(account)\n        delay = random.randint(*EXTRA_INTERVAL)\n        log('WAIT', account.label, f'Prossimo bump extra tra {format_time(delay)}')\n        await asyncio.sleep(delay)\n\n\nasync def main():\n    try:\n        accounts = load_accounts()\n    except ValueError as exc:\n        log('ERROR', 'SISTEMA', str(exc))\n        return 1\n    log('INFO', 'SISTEMA', 'DISBOARD AUTO BUMPER AVVIATO \u2014 4 server in ciclo + 1 extra')\n    try:\n        for account in accounts:\n            if await connect_account(account):\n                await asyncio.sleep(3)\n        connected = sum(not account.disabled for account in accounts)\n        if not connected:\n            log('ERROR', 'SISTEMA', 'Nessun account connesso \u2014 arresto.')\n            return 1\n        log('INFO', 'SISTEMA', f'{connected}/5 account connessi!')\n        extra_task = asyncio.create_task(extra_loop(accounts[4]))\n        try:\n            await main_loop(accounts)\n        finally:\n            extra_task.cancel()\n            await asyncio.gather(extra_task, return_exceptions=True)\n    finally:\n        for account in accounts:\n            if account.client is not None:\n                await account.client.close()\n        await asyncio.gather(*(a.connection for a in accounts if a.connection), return_exceptions=True)\n    return 0\n\n\nif __name__ == '__main__':\n    try:\n        raise SystemExit(asyncio.run(main()))\n    except KeyboardInterrupt:\n        pass\n";
const PYTHON = process.env.PYTHON_BIN || 'python3';
const CHECK_DEPENDENCIES = [
    'import sys, importlib.metadata as m',
    'assert sys.version_info >= (3, 10)',
    'assert m.version("discord.py-self") == "2.1.0"',
    'assert m.version("tzdata") == "2026.6"',
    'import discord, zoneinfo',
    'assert hasattr(discord.abc.Messageable, "application_commands")',
].join('; ');

let currentChild;
let stopped = false;

function run(args, env, quiet = false) {
    return new Promise((resolve, reject) => {
        const child = spawn(PYTHON, args, {
            env,
            stdio: quiet ? 'ignore' : 'inherit',
        });
        currentChild = child;
        child.once('error', reject);
        child.once('close', (code, signal) => {
            if (currentChild === child) currentChild = undefined;
            if (signal) return resolve(128);
            resolve(code ?? 1);
        });
    });
}

for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
        stopped = true;
        if (currentChild && !currentChild.killed) currentChild.kill(signal);
    });
}

async function main() {
    let dependencyDir;
    let env = { ...process.env, PYTHONUNBUFFERED: '1' };
    try {
        let result;
        try {
            result = await run(['-c', CHECK_DEPENDENCIES], env, true);
        } catch (error) {
            if (error.code === 'ENOENT') {
                console.error('❌ Python 3.10+ non trovato. Installa Python 3 e pip nel runtime.');
                return 1;
            }
            throw error;
        }
        if (stopped) return 1;
        if (result !== 0) {
            console.log('📦 Installazione delle dipendenze Python in una cartella temporanea...');
            dependencyDir = mkdtempSync(join(tmpdir(), 'autobump-deps-'));
            env = { ...env, PYTHONPATH: [dependencyDir, env.PYTHONPATH].filter(Boolean).join(delimiter) };
            result = await run([
                '-m', 'pip', 'install', '--disable-pip-version-check', '--no-input',
                '--target', dependencyDir, 'discord.py-self==2.1.0', 'tzdata==2026.6',
            ], env);
            if (result !== 0 || stopped) {
                console.error('❌ Installazione dipendenze fallita: verifica Python 3.10+, pip e accesso a PyPI.');
                return 1;
            }
            if (await run(['-c', CHECK_DEPENDENCIES], env, true) !== 0) {
                console.error('❌ Dipendenze Python installate ma non disponibili.');
                return 1;
            }
        }
        if (stopped) return 1;
        return await run(['-u', '-c', PYTHON_SOURCE], env);
    } finally {
        if (dependencyDir) rmSync(dependencyDir, { recursive: true, force: true });
    }
}

main().then(code => { process.exitCode = code; }).catch(error => {
    console.error(`❌ Impossibile avviare Python: ${error.code || error.name}`);
    process.exitCode = 1;
});
