# Discord Media Uploader

## Deploy on Railway
1. Push this repo to GitHub.
2. Railway → New Project → Deploy from GitHub repo.
3. Add one variable: `TOKEN` = your Discord token.
4. Deploy. Put files to upload in `media/` (committed to git).

(Optional) Attach a Railway Volume so `logs.log` survives redeploys.

## Local run
    pip install -r requirements.txt
    TOKEN=xxxx python media.py

## Commands (type them in Discord)
- `!tm <channel_id> [count]`
- `!tc <source_id> <target_id> [count]`
- `!kaboom [count]`
- `!clone <old_id> <new_id>`
- `!bump`
