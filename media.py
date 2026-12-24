import datetime
import os
import random
import shutil
import asyncio
import discord
from discord.ext import commands

LARGE_MEDIA = ""
CONTENT_FOLDER = ""
LOG_FILE = ""

# Max file size limit: 500 MB
MAX_FILE_SIZE = 500 * 1024 * 1024

bot = commands.Bot(command_prefix='!', self_bot=True)


def initialize():
    global CONTENT_FOLDER, LOG_FILE, LARGE_MEDIA

    base_dir = os.path.dirname(os.path.abspath(__file__))
    CONTENT_FOLDER = os.path.join(base_dir, "media")
    LARGE_MEDIA = os.path.join(base_dir, "large")

    # If a Railway volume is attached, keep the upload log there so it
    # survives redeploys (prevents re-uploading files). Railway sets this
    # variable automatically, no configuration needed.
    log_dir = os.getenv("RAILWAY_VOLUME_MOUNT_PATH") or base_dir
    LOG_FILE = os.path.join(log_dir, "logs.log")

    prerequisite()


def prerequisite():
    if not os.path.exists(CONTENT_FOLDER):
        os.makedirs(CONTENT_FOLDER)

    if not os.path.exists(LARGE_MEDIA):
        os.makedirs(LARGE_MEDIA)

    if not os.path.exists(LOG_FILE):
        with open(LOG_FILE, 'w') as file:
            file.write("----------------------------------------\n")
            file.write("        Time         Size (MB)    Name\n")
            file.write("----------------------------------------\n")


# --- Anti-Detection & Jitter Engine ---

def get_time_multiplier() -> float:
    """Night Multiplier: Slows actions down between 02:00 and 08:00 UTC."""
    current_utc_hour = datetime.datetime.now(datetime.timezone.utc).hour
    if 2 <= current_utc_hour < 8:
        mult = random.uniform(2.5, 5.0)
        return mult
    return 1.0


async def anti_detection_pause():
    """Applies randomized delays + occasional long human breaks."""
    multiplier = get_time_multiplier()
    
    # Base randomized delay: 1.2s to 4.0s
    base_delay = random.uniform(1.2, 4.0) * multiplier

    # 12% chance for an extended coffee/distraction pause
    if random.random() < 0.12:
        long_break = random.uniform(12.0, 28.0) * multiplier
        print(f"☕ [Anti-Detection] Taking a random human break: {long_break:.1f}s...")
        await asyncio.sleep(long_break)
    else:
        await asyncio.sleep(base_delay)


async def send_with_typing(channel, files):
    """Simulates realistic human typing behavior before sending."""
    multiplier = get_time_multiplier()
    typing_duration = random.uniform(1.0, 2.5) * multiplier
    
    async with channel.typing():
        await asyncio.sleep(typing_duration)
        await channel.send(files=files)


# --- Core Batch Upload Logic ---

async def send_media_in_batches(channel, batch_size=1):
    batch_size = max(1, min(batch_size, 10))

    with open(LOG_FILE, 'r') as file:
        logs = file.read()

    content_files = [(os.path.join(CONTENT_FOLDER, f), f) for f in os.listdir(CONTENT_FOLDER) if os.path.isfile(os.path.join(CONTENT_FOLDER, f))]
    large_files = [(os.path.join(LARGE_MEDIA, f), f) for f in os.listdir(LARGE_MEDIA) if os.path.isfile(os.path.join(LARGE_MEDIA, f))]
    
    all_files_to_upload = content_files + large_files
    valid_files = []

    for file_path, filename in all_files_to_upload:
        if filename in logs:
            continue

        filesize_bytes = os.path.getsize(file_path)
        filesize_mb = filesize_bytes / (1024 * 1024)

        if filesize_bytes > MAX_FILE_SIZE:
            print(f"⚠️ Skipped {filename}: Size ({filesize_mb:.2f} MB) exceeds limit.")
            if os.path.dirname(file_path) == CONTENT_FOLDER:
                shutil.move(file_path, os.path.join(LARGE_MEDIA, filename))
            continue

        valid_files.append((file_path, filename, filesize_mb))

    # Anti-Detection: Shuffle file queue to avoid predictable alphabetized transfers
    random.shuffle(valid_files)

    total_files = len(valid_files)
    uploaded_count = 0

    for i in range(0, total_files, batch_size):
        batch = valid_files[i:i + batch_size]
        discord_files = [discord.File(f_path, f_name) for f_path, f_name, _ in batch]
        batch_names = ", ".join([f[1] for f in batch])
        print(f"📤 Uploading [{uploaded_count + 1}-{uploaded_count + len(batch)}/{total_files}]: {batch_names}")

        try:
            await send_with_typing(channel, discord_files)
            current_time = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")

            with open(LOG_FILE, 'a') as file:
                for file_path, filename, filesize_mb in batch:
                    file.write(f"{current_time} {filesize_mb:10.2f}    {filename}\n")
                    print(f"Uploaded: {current_time} {filesize_mb:6.2f} MB  {filename}")

            uploaded_count += len(batch)
            await anti_detection_pause()

        except Exception as e:
            print(f"Failed to upload batch ({batch_names}): {e}")
            for file_path, filename, _ in batch:
                if os.path.dirname(file_path) == CONTENT_FOLDER:
                    shutil.move(file_path, os.path.join(LARGE_MEDIA, filename))


def find_channel_by_id(channel_id: int):
    target = bot.get_channel(channel_id)
    if not target:
        for guild in bot.guilds:
            target = guild.get_channel(channel_id)
            if target:
                break
    return target


@bot.event
async def on_ready():
    print(f'Logged in as {bot.user}')
    print("\nCommands:")
    print("  • !tm <channel_id> [count]          -> Upload local folder to a channel")
    print("  • !tc <source_id> <target_id> [cnt] -> Transfer files between 2 channels")
    print("  • !kaboom [count]                   -> Upload local folder to current channel")
    print("  • !clone <old_id> <new_id>          -> Clone category")
    print("  • !bump                             -> Start fuzzy auto-bumper\n")


@bot.event
async def on_message(message):
    if message.author != bot.user:
        return

    # 1. Transfer Channel to Channel (!tc <source_id> <target_id> [count])
    if message.content.startswith("!tc"):
        parts = message.content.split()
        if len(parts) >= 3:
            try:
                source_id = int(parts[1])
                target_id = int(parts[2])
                batch_size = max(1, min(int(parts[3]), 10)) if len(parts) >= 4 else 1

                await message.delete()

                source_channel = find_channel_by_id(source_id)
                target_channel = find_channel_by_id(target_id)

                if not source_channel or not target_channel:
                    print("❌ One or both channel IDs were not found.")
                    return

                print(f"🔄 Moving media from #{source_channel.name} to #{target_channel.name}...")

                file_batch = []
                total_transferred = 0

                async for msg in source_channel.history(limit=None, oldest_first=True):
                    for attachment in msg.attachments:
                        if attachment.size > MAX_FILE_SIZE:
                            print(f"⚠️ Skipped oversized file: {attachment.filename}")
                            continue

                        try:
                            discord_file = await attachment.to_file()
                            file_batch.append(discord_file)
                        except Exception as fetch_err:
                            print(f"❌ Failed downloading {attachment.filename}: {fetch_err}")
                            continue

                        if len(file_batch) >= batch_size:
                            try:
                                await send_with_typing(target_channel, file_batch)
                                total_transferred += len(file_batch)
                                print(f"📤 Sent {len(file_batch)} file(s) (Total: {total_transferred})")
                                file_batch = []
                                await anti_detection_pause()
                            except Exception as send_err:
                                print(f"❌ Send failed: {send_err}")
                                file_batch = []

                if file_batch:
                    try:
                        await send_with_typing(target_channel, file_batch)
                        total_transferred += len(file_batch)
                    except Exception as send_err:
                        print(f"❌ Final batch send failed: {send_err}")

                print(f"✅ Transfer complete! Total: {total_transferred} files.")

            except ValueError:
                print("Usage: !tc <source_id> <target_id> [count]")

    # 2. Transfer Local Media to Channel (!tm <channel_id> [count])
    elif message.content.startswith("!tm"):
        parts = message.content.split()
        if len(parts) >= 2:
            try:
                target_channel_id = int(parts[1])
                batch_size = int(parts[2]) if len(parts) >= 3 else 1
                await message.delete()

                target_channel = find_channel_by_id(target_channel_id)
                if not target_channel:
                    print("❌ Target channel not found.")
                    return

                print(f"🔄 Uploading local media to #{target_channel.name} ({batch_size}/msg)...")
                await send_media_in_batches(target_channel, batch_size=batch_size)
                print("\n✅ Upload Complete!")
            except ValueError:
                print("Usage: !tm <channel_id> [count]")

    # 3. Clone Category (!clone <old_id> <new_id>)
    elif message.content.startswith("!clone"):
        parts = message.content.split()
        if len(parts) == 3:
            try:
                old_category_id = int(parts[1])
                new_category_id = int(parts[2])
                guild = message.guild
                await message.delete()

                source_category = next((g.get_channel(old_category_id) for g in bot.guilds if isinstance(g.get_channel(old_category_id), discord.CategoryChannel)), None)
                target_category = guild.get_channel(new_category_id)

                if not source_category or not target_category or not isinstance(target_category, discord.CategoryChannel):
                    print("❌ Invalid source or target category ID.")
                    return

                print(f"🔄 Cloning channels from {source_category.name} to {target_category.name}...")
                existing_channel_names = {c.name.lower() for c in target_category.text_channels}

                for channel in source_category.text_channels:
                    try:
                        if channel.name.lower() in existing_channel_names:
                            continue

                        new_channel = await guild.create_text_channel(channel.name, category=target_category, nsfw=True)
                        print(f"Cloning: {channel.name} -> {new_channel.name}")

                        messages = [m async for m in channel.history(limit=None, oldest_first=True)]
                        for m in messages:
                            content_to_send = f"**{m.author.name}**: {m.content}"
                            files = [await a.to_file() for a in m.attachments]
                            if content_to_send.strip() or files:
                                await send_with_typing(new_channel, files)
                                await anti_detection_pause()
                    except Exception as e:
                        print(f"Error copying {channel.name}: {e}")

                print(f"✅ Finished cloning into {target_category.name}!")
            except ValueError:
                print("Usage: !clone <old_category_id> <new_category_id>")

    # 4. Kaboom (!kaboom [count])
    elif message.content.startswith("!kaboom"):
        parts = message.content.split()
        batch_size = int(parts[1]) if len(parts) >= 2 and parts[1].isdigit() else 1

        try:
            await message.delete()
        except discord.errors.NotFound:
            pass

        print(f"🔄 Uploading local media to current channel ({batch_size}/msg)...")
        try:
            await send_media_in_batches(message.channel, batch_size=batch_size)
            print("\n✅ Upload Complete!")
        except Exception as ex:
            print(f"Error: {ex}")

    # 5. Fuzzy Auto-Bump (!bump)
    elif message.content.startswith("!bump"):
        try:
            await message.delete()
        except discord.errors.NotFound:
            pass

        channel = message.channel
        print("🤖 Fuzzy Auto-bump active (1h55m to 2h10m interval).")
        disboard_bot_id = 302050872383242240

        while True:
            try:
                app_commands = await channel.application_commands()
                disboard_cmd = next((cmd for cmd in app_commands if cmd.name == "bump" and cmd.application_id == disboard_bot_id), None)
                if disboard_cmd:
                    await disboard_cmd()
                    print(f"[{datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] Executed /bump.")
                else:
                    print("⚠️ /bump command not found.")
            except Exception as e:
                print(f"Bump error: {e}")

            # Random interval: 1h55m (6900s) to 2h10m (7800s)
            fuzz_sleep = random.randint(6900, 7800)
            next_run = (datetime.datetime.now() + datetime.timedelta(seconds=fuzz_sleep)).strftime('%H:%M:%S')
            print(f"⏳ Sleeping {fuzz_sleep / 60:.1f} minutes until ~{next_run}...")
            await asyncio.sleep(fuzz_sleep)


if __name__ == '__main__':
    initialize()
    TOKEN = os.getenv("TOKEN")
    if not TOKEN:
        raise SystemExit("Missing TOKEN environment variable.")
    bot.run(TOKEN)
