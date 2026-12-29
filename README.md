<p align="center">
  <img src="docs/media/cover.png" alt="OpenDeck: small agents, each at its own computer on its own desk, connected to each other and to the cloud" width="100%">
</p>

# OpenDeck

**Your own team of AI agents, on your own server, running on your own ChatGPT plan.**

OpenDeck is a self-hosted web dashboard for autonomous AI agents. Each agent gets its own computer: a Linux desktop you can watch live, a browser, a terminal and files. Agents work from chat, on schedules, and when messages arrive on Telegram, WhatsApp or email. They pass work to each other in teams, remember what they learn, and tell you when they need you.

People sign in with **Continue with OpenAI**. Their agents run on the Codex CLI with their own ChatGPT plan. There are no API keys, and nobody pays for anyone else's usage.

<p align="center">
  <img src="docs/media/opendeck-tour.gif" alt="A 60-second tour of OpenDeck: agents get their own computers, work on requests, hand work to each other, run on schedules, answer messages and share memory" width="90%">
  <br><sub>60-second tour · <a href="https://github.com/ramielzohbi/OpenDeck/raw/main/docs/media/opendeck-tour.mp4">download the full-quality MP4</a></sub>
</p>

---

## Contents

- [What it does](#what-it-does)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Run it on your computer](#run-it-on-your-computer)
- [Deploy on a server](#deploy-on-a-server)
- [First steps after installing](#first-steps-after-installing)
- [Updating, backups and logs](#updating-backups-and-logs)
- [Configuration](#configuration)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [License](#license)

See also [INSTRUCTIONS.md](INSTRUCTIONS.md) for a one-page summary of the project and every deployment requirement.

## What it does

**Agents with their own computers**
- An Ubuntu desktop in Docker for every agent, shown live in the dashboard (noVNC). You can watch it work or take over the mouse and keyboard.
- Chromium, a terminal, Python, Node, ffmpeg and `sudo`. The agent installs what else it needs.
- A home folder that survives restarts. Drop files in the chat and they land in `~/workspace/inbox`. Agents put finished work in `~/workspace/outbox`.
- A **Files** tab to browse, upload and download. Markdown files open formatted in a side pane, with Copy, Download and Raw view.
- Idle computers stop by themselves and start again on the next message, so one server can hold many agents.

**Agents that work without you**
- **Chat.** Each conversation keeps its own session. Every reply links to a full trace of the run: each tool call, its result and any error.
- **Schedules.** Cron-style recurring work, like "every weekday at 9:00, check the site and report changes". Agents can create their own schedules.
- **Channels.** Telegram, WhatsApp, email (IMAP/SMTP), Facebook Messenger, Instagram DMs and webhooks wake an agent the moment a message arrives, and the reply goes back to the sender. Unknown senders wait for your approval.
- **Voice.** Agents understand voice messages and answer with a voice of their own. They can place WhatsApp calls and hold a live conversation. This needs the optional voice service.
- **Image generation.** Agents create images on your plan, and the images show up in the chat.
- **Storyboards** for video work: scenes, reference media and prompts on a timeline.

**Agents that work together**
- **Teams.** A lead agent and specialists share a room you can watch. The lead hands out tasks, and results flow back to it automatically. A task board shows who is doing what.
- **Messages between agents**, file hand-offs, and a notification for you when something needs a person.
- **Memory.** Agents save preferences, corrections, people and how-tos. Memory can be private to one agent or shared by all, and you can see and edit all of it.
- **Skills.** These are folders of instructions and scripts. Add them from a `.zip`, `.skill` or a single `SKILL.md`, share them with every agent, and edit them in the dashboard.
- **App connections** through Composio: Gmail, Calendar, Slack, Instagram, YouTube and 250+ more. You can also add any MCP server per agent.
- **Workspaces** keep separate crews apart.

**Built for more than one person**
- Everyone signs in with their own ChatGPT plan. The first person to sign in becomes the admin.
- The admin chooses who may join (open, approval or closed), how many agents each person gets, and how many computers may run at once and per person. The admin also sets CPU, memory and run-time limits.
- Sign-in tokens are encrypted at rest and only written into their owner's own agent computers.
- A structured log page and a health monitor that restarts any computer that should be running. Every failed run ends with a clear reason in the chat. No failure is silent.

## How it works

```
 Browser ──HTTPS──▶ Caddy ──▶ OpenDeck server (Node.js: Hono API + React dashboard, SQLite)
                                   │
                                   │  docker run / docker exec
                                   ▼
                    ┌──────────────────────────────────────────┐
                    │  Agent computer (one Docker container)    │
                    │  Linux desktop · Chromium · terminal      │
                    │  Codex CLI, signed in with the owner's    │
                    │  ChatGPT plan                             │
                    │  ~/workspace (inbox, outbox) persists     │
                    └──────────────────────────────────────────┘
                                   │
                                   └──MCP──▶ OpenDeck tools: message agents, notify,
                                             schedules, teams, memory, files, channels
```

- When someone clicks **Continue with OpenAI**, OpenDeck runs Codex's device-code sign-in in a short-lived container. The person approves the code on OpenAI's site. OpenDeck keeps the resulting tokens encrypted.
- Each run starts Codex inside the agent's computer with that agent's instructions, memories, skills and tools. OpenDeck streams every step to the dashboard as it happens.
- Agents call back into OpenDeck through an MCP endpoint (port 4911) to message each other, set schedules, remember things and notify you. Each agent authenticates with its own token.

## Requirements

- **Docker** (Docker Desktop on macOS, Docker Engine on Linux)
- **Node.js 22.13+** with npm
- **A ChatGPT plan with Codex** for everyone who signs in. If OpenAI says device codes are off, turn on *Device code authorization for Codex* in ChatGPT → Settings → Security.
- About **10 GB of disk** for the images, plus room for agents' files. Allow **1 to 2 GB of memory** per running agent computer.

Full details, sizes and optional services are in [INSTRUCTIONS.md](INSTRUCTIONS.md).

## Run it on your computer

This works on macOS and Linux.

1. **Start Docker** (open Docker Desktop on a Mac) and check it works:
   ```bash
   docker info
   ```
2. **Get the code:**
   ```bash
   git clone https://github.com/ramielzohbi/OpenDeck.git
   cd OpenDeck
   ```
3. **Install, build the agent computer image and the dashboard.** The image takes 10 to 20 minutes the first time.
   ```bash
   npm install
   npm run image
   npm run build
   ```
4. **Start OpenDeck:**
   ```bash
   npm start
   ```
   On Linux, start it with `MCP_HOST=0.0.0.0 npm start` so agent computers can reach it. Keep port 4911 closed to anything outside your machine.
5. **Open http://localhost:4910**, click **Continue with OpenAI** and approve the code. You are the admin.
6. **Create your first agent** (top of the sidebar → New agent), give it a name and a role, and say hello in the chat.

To keep OpenDeck running in the background on a Mac and restart it if it stops:

```bash
scripts/install-mac-service.sh          # install and start
scripts/install-mac-service.sh remove   # stop and remove
```

Optional voice features (voice messages and live calls) need the voice image (about 4.6 GB):

```bash
docker build -t opendeck-voice:latest docker/voice
```

## Deploy on a server

These steps set up OpenDeck on a fresh **Ubuntu 24.04** server with a domain, HTTPS, a firewall and nightly backups. Run them as `root`. Replace `opendeck.example.com` with your domain, and point that domain's DNS **A record** at the server first.

**1. Install Docker, Node.js 22, Caddy and the tools**

```bash
apt update && apt upgrade -y
curl -fsSL https://get.docker.com | sh
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt install -y nodejs caddy git rsync sqlite3 ufw
node -v && docker --version && caddy version
```

**2. Create the OpenDeck user and folders**

```bash
useradd --system --create-home --home-dir /opt/opendeck --shell /usr/sbin/nologin opendeck
usermod -aG docker opendeck
mkdir -p /opt/opendeck/data /etc/opendeck
chown -R opendeck:opendeck /opt/opendeck
```

**3. Get the code and build it**

```bash
git clone https://github.com/ramielzohbi/OpenDeck.git /opt/opendeck/app
chown -R opendeck:opendeck /opt/opendeck/app
sudo -u opendeck -H bash -c 'cd /opt/opendeck/app && npm ci && npx vite build'
```

**4. Build the agent computer image.** This takes 10 to 20 minutes. Add the voice image if you want voice features.

```bash
docker build -t opendeck-agent:latest /opt/opendeck/app/docker/agent
# optional:
docker build -t opendeck-voice:latest /opt/opendeck/app/docker/voice
```

**5. Write the settings.** The secret key encrypts everyone's sign-in tokens. Keep a copy somewhere safe.

```bash
cat > /etc/opendeck/env <<EOF
NODE_ENV=production
HOST=127.0.0.1
PORT=4910
MCP_HOST=0.0.0.0
MCP_PORT=4911
OPENDECK_DATA_DIR=/opt/opendeck/data
CONTAINER_HOST_ALIAS=host.docker.internal
OPENDECK_SECRET_KEY=$(openssl rand -base64 32)
EOF
chmod 600 /etc/opendeck/env
```

**6. Run OpenDeck as a service**

```bash
cp /opt/opendeck/app/deploy/opendeck.service /etc/systemd/system/opendeck.service
systemctl daemon-reload
systemctl enable --now opendeck
curl -s http://127.0.0.1:4910/api/health    # {"ok":true,...}
```

**7. Close the firewall.** The web goes through Caddy. Agent computers (Docker's networks) may reach port 4911. Nothing else may.

```bash
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow from 172.16.0.0/12 to any port 4911 proto tcp comment 'agent computers to OpenDeck'
ufw --force enable
```

**8. Serve it over HTTPS with Caddy.** Caddy gets the certificate by itself.

```bash
sed 's/opendeck.example.com/YOUR.DOMAIN/' /opt/opendeck/app/deploy/Caddyfile > /etc/caddy/Caddyfile
systemctl reload caddy
```

**9. Sign in.** Open `https://YOUR.DOMAIN`, click **Continue with OpenAI** and approve the code. The first account becomes the admin. Go to **Admin** to set who may sign up next (open, approval or closed) and how many agents each person gets. Go to **Settings** to set the public URL and the limits for agent computers.

**10. Back up every night.** This keeps 14 days of the database and files.

```bash
install -m 700 /opt/opendeck/app/deploy/backup.sh /usr/local/sbin/opendeck-backup
echo '17 3 * * * root /usr/local/sbin/opendeck-backup >> /var/log/opendeck-backup.log 2>&1' > /etc/cron.d/opendeck-backup
```

Backups go to `/var/backups/opendeck`. Copy them off the server now and then, together with `/etc/opendeck/env`, which holds the secret key.

## First steps after installing

1. **Create an agent**: give it a name, a role and instructions. Its computer starts on the first message.
2. **Chat with it.** Ask for something real, like "research three competitors and write a summary to your outbox". Click **trace** on a reply to see every step.
3. **Watch its desktop** in the Desktop tab while it browses.
4. **Give it a schedule** (agent → Schedules), or just ask the agent to schedule itself.
5. **Connect a channel** (agent → Channels): a Telegram bot token, WhatsApp by QR code, or a mailbox.
6. **Build a team** (sidebar → Teams): pick a lead and specialists, then give the lead a goal.

## Updating, backups and logs

**Update a server from a clone on the server:**

```bash
cd /opt/opendeck/app
sudo -u opendeck git pull
sudo -u opendeck -H bash -c 'npm ci && npx vite build'
systemctl restart opendeck
```

**Or push your local checkout to the server** (rsync over SSH, then build and restart):

```bash
OPENDECK_SERVER=root@your-server deploy/update.sh            # code only
OPENDECK_SERVER=root@your-server deploy/update.sh --image    # also rebuild the agent image
```

`OPENDECK_SSH_KEY=~/.ssh/your_key` picks a different SSH key.

Runs in progress when OpenDeck restarts are marked *interrupted*. Queued runs resume. To avoid interrupting anyone, check **Logs** or the overview for running work before you restart.

**Logs:** the **Logs** page in the dashboard, `journalctl -u opendeck -f` on a server, and `data/logs/` on disk.

**Restore a backup:** stop OpenDeck, unpack the archive, put `opendeck.sqlite` and the files back into the data folder, keep the same `OPENDECK_SECRET_KEY`, and start OpenDeck again.

## Configuration

Settings come from environment variables: `.env` locally, `/etc/opendeck/env` on a server. All of them are optional. See [`.env.example`](.env.example) for the full list and [INSTRUCTIONS.md](INSTRUCTIONS.md#settings) for what each one does. Limits that change while OpenDeck runs live in the app: sign-up mode, agents per person, max computers, idle minutes, CPU and memory per computer, and run-time limit.

## Troubleshooting

| What you see | What to do |
|---|---|
| "Docker is not reachable" | Start Docker Desktop, or `systemctl start docker`. On a server, the `opendeck` user must be in the `docker` group. |
| Sign-in says device codes are off | ChatGPT → Settings → Security → turn on *Device code authorization for Codex*, then try again. |
| Sign-in or the first run hangs | The agent image is missing. Run `npm run image` (or the `docker build` from step 4). |
| Agents can't reach OpenDeck tools (messages, schedules fail) | On Linux, set `MCP_HOST=0.0.0.0` and allow port 4911 from `172.16.0.0/12`. |
| A run fails with a plan limit | That person's ChatGPT plan hit its usage limit. Retry after it resets. |
| The server feels slow | Lower *max computers* or *computers per person* in Settings, or give the server more memory. |

## Development

```bash
npm install
npm run dev        # API with reload + Vite dev server + watch build
npm test           # test suite (Vitest)
npm run typecheck
```

The code is laid out like this:
- `src/server/`: API, accounts, runner, scheduler, channels, teams, memory, Docker control
- `src/web/`: React dashboard
- `src/shared/`: types and helpers shared by both
- `docker/agent/`: the agent computer image
- `docker/voice/`: the optional voice service
- `deploy/`: systemd service, Caddy config, backup and update scripts

Issues and pull requests are welcome.

## License

[MIT](LICENSE)
