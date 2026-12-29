import path from 'node:path';
import type { Logger } from 'pino';
import { Bus } from './bus.ts';
import { Store } from './db.ts';
import { Docker } from './docker.ts';
import { DockerComputer, HOME, WORKSPACE, type Computer } from './computer.ts';
import { Settings } from './settings.ts';
import { Composio } from './composio.ts';
import { RunManager, type McpConfigBuilder } from './runner.ts';
import { Scheduler } from './scheduler.ts';
import { SharedSkills } from './shared-skills.ts';
import { CodexImageGen, type ImageGen } from './imagegen.ts';
import { ChannelManager, type ConnectorFactory } from './channels/manager.ts';
import { TeamManager } from './teams.ts';
import { WorkspaceManager } from './workspaces.ts';
import { McpAuth, serverKey, tokenValue } from './mcp-auth.ts';
import { StoryboardManager } from './storyboards.ts';
import { VideoModels } from './video-models.ts';
import { Capacity } from './capacity.ts';
import { DockerVoice, type Voice } from './voice.ts';
import { WhatsAppCalls } from './calls.ts';
import { Accounts, DockerDeviceLogins, type DeviceLoginRunner } from './accounts.ts';
import { Feedback } from './feedback.ts';
import type { Config } from './config.ts';
import type { Agent, AgentStatus } from '../shared/types.ts';

export interface Platform {
  config: Config;
  store: Store;
  bus: Bus;
  log: Logger;
  docker: Docker;
  computer: Computer;
  settings: Settings;
  composio: Composio;
  mcpAuth: McpAuth;
  runs: RunManager;
  scheduler: Scheduler;
  /** Shared skills of the person who owns the agents (everyone has their own set). */
  skillsFor(userId: string): SharedSkills;
  accounts: Accounts;
  feedback: Feedback;
  capacity: Capacity;
  voice: Voice;
  calls: WhatsAppCalls;
  imageGen: ImageGen;
  channels: ChannelManager;
  teams: TeamManager;
  workspaces: WorkspaceManager;
  storyboards: StoryboardManager;
  videoModels: VideoModels;
  status(agent: Agent): Promise<AgentStatus>;
  imageReady(): Promise<boolean>;
  buildImage(): Promise<boolean>;
  monitor: HealthMonitor;
  logFile: string;
}

/** The MCP servers an agent's Claude Code gets for one run. */
export function mcpBuilder(deps: {
  config: Config;
  store: Store;
  composio: Composio;
  log: Logger;
  mcpAuth?: McpAuth;
  /** Composio Connect (a ck_ key) holds the admin's own accounts, so only the admin's agents may use it. */
  composioAllowed?: (agent: Agent) => boolean;
}): McpConfigBuilder {
  return async (agent, runId, note) => {
    const servers: Record<string, unknown> = {
      deck: {
        type: 'http',
        url: `http://${deps.config.containerHostAlias}:${deps.config.mcpPort}/mcp`,
        headers: { Authorization: `Bearer ${deps.store.agentToken(agent.id)}`, 'X-Deck-Run': runId },
      },
    };
    if (agent.browserEnabled)
      servers.browser = {
        type: 'stdio',
        command: 'playwright-mcp',
        args: [
          '--browser',
          'chromium',
          '--user-data-dir',
          // Agents on a shared computer each keep their own browser logins.
          agent.ownComputer ? `${HOME}/.browser-profile` : `${HOME}/.browser-profiles/${agent.slug}`,
          '--output-dir',
          agent.ownComputer ? `${WORKSPACE}/outbox/browser` : `${WORKSPACE}/${agent.slug}/outbox/browser`,
          '--viewport-size',
          '1500,900',
        ],
        // Codex starts tool servers with a bare environment: without these the browser is not found, or stays off the desktop.
        env: { PLAYWRIGHT_BROWSERS_PATH: '/ms-playwright', DISPLAY: ':99', PULSE_SERVER: 'unix:/tmp/pulse/native' },
      };
    if (agent.composioEnabled && deps.composio.enabled(agent) && (deps.composioAllowed?.(agent) ?? true)) {
      try {
        const composio = await deps.composio.mcpFor(agent);
        servers.composio = { type: 'http', url: composio.url, headers: composio.headers };
      } catch (error) {
        const message = `Composio is unavailable for this run: ${error instanceof Error ? error.message : String(error)}`;
        deps.log.warn({ component: 'composio', agentId: agent.id, runId }, message);
        note(message);
      }
    }
    for (const server of agent.mcpServers) {
      if (!server.enabled || !server.name || ['deck', 'browser', 'composio'].includes(server.name)) continue;
      const headers = { ...(server.headers ?? {}) };
      const env = { ...(server.env ?? {}) };
      const key = serverKey(server);
      if (server.auth === 'token') {
        const token = deps.mcpAuth?.token(agent.id, key);
        if (!token) {
          note(`${server.name} has no API key saved, so it is off for this run. Add the key under Connectors.`);
          continue;
        }
        const name = server.tokenName || (server.type === 'stdio' ? 'API_KEY' : 'Authorization');
        if (server.type === 'stdio') env[name] = token;
        else headers[name] = tokenValue(server, token);
      } else if (server.auth === 'oauth' && server.type !== 'stdio') {
        try {
          if (!deps.mcpAuth) throw new Error('sign-in is unavailable');
          headers.Authorization = await deps.mcpAuth.bearer(agent, server);
        } catch (error) {
          note(`${server.name} is off for this run: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
      }
      servers[server.name] =
        server.type === 'stdio'
          ? { type: 'stdio', command: server.command, args: server.args ?? [], env }
          : { type: server.type, url: server.url, headers };
    }
    return servers;
  };
}

/**
 * Keeps agents that should be running actually running. Containers already restart on crash
 * (restart: unless-stopped); this catches the rest, such as a deleted container or a stopped
 * Docker, and records every incident in the log and notifications.
 */
export class HealthMonitor {
  private timer: NodeJS.Timeout | null = null;
  private last = new Map<string, string>();
  private restarting = new Set<string>();

  constructor(private platform: Pick<Platform, 'store' | 'bus' | 'log' | 'computer' | 'status'>) {}

  start(intervalMs = 20_000) {
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
    void this.tick();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick() {
    const { store, bus, log, computer } = this.platform;
    for (const agent of store.agents()) {
      let status: AgentStatus;
      try {
        status = await this.platform.status(agent);
      } catch (error) {
        log.error({ component: 'health', agentId: agent.id, err: error }, 'Health check failed');
        continue;
      }
      bus.emit({ type: 'status', status });
      const key = `${status.container}/${status.health}`;
      const previous = this.last.get(agent.id);
      this.last.set(agent.id, key);
      if (previous && previous !== key)
        log.info({ component: 'health', agentId: agent.id, from: previous, to: key }, `${agent.name}: computer ${key}`);
      const unhealthy = status.container !== 'running' || status.health === 'unhealthy';
      if (agent.desired === 'running' && unhealthy && !this.restarting.has(agent.id)) {
        this.restarting.add(agent.id);
        log.warn({ component: 'health', agentId: agent.id, state: key }, `${agent.name}'s computer is ${key}; restarting it`);
        const notification = store.addNotification({
          agentId: agent.id,
          level: 'warning',
          title: `${agent.name}: computer was ${status.container}`,
          body: `AgentDeck is restarting it automatically.${status.lastError ? ` Last error: ${status.lastError}` : ''}`,
          runId: null,
        });
        bus.emit({ type: 'notification', notification });
        try {
          if (status.health === 'unhealthy') await computer.stop(agent);
          await computer.ensureRunning(agent);
          log.info({ component: 'health', agentId: agent.id }, `${agent.name}'s computer recovered`);
        } catch (error) {
          log.error({ component: 'health', agentId: agent.id, err: error }, `Could not restart ${agent.name}'s computer`);
        } finally {
          this.restarting.delete(agent.id);
        }
      }
    }
  }
}

export function createPlatform(config: Config, log: Logger, bus: Bus, overrides: Partial<Pick<Platform, 'computer' | 'docker' | 'imageGen' | 'voice'>> & { codexBin?: string; fetchImpl?: typeof fetch; connectors?: ConnectorFactory; logins?: DeviceLoginRunner } = {}): Platform {
  const store = new Store(path.join(config.dataDir, 'opendeck.sqlite'));
  const settings = new Settings(store);
  const docker = overrides.docker ?? new Docker(config.dockerBin);
  const computer =
    overrides.computer ??
    new DockerComputer(docker, {
      image: config.image,
      memoryMb: () => settings.agentMemoryMb(),
      cpus: () => settings.agentCpus(),
      hostAlias: config.containerHostAlias,
      log,
      sharers: (agent) => store.agents(agent.workspaceId).filter((a) => !a.ownComputer && a.id !== agent.id),
      network: 'opendeck-net',
      mcpPort: config.mcpPort,
    });
  const composio = new Composio(store, settings, log, overrides.fetchImpl);
  const accounts = new Accounts({ store, dataDir: config.dataDir, log, logins: overrides.logins ?? new DockerDeviceLogins(docker, { image: config.image, log }) });
  const skillSets = new Map<string, SharedSkills>();
  const skillsFor = (userId: string) => {
    const key = userId.replace(/[^a-zA-Z0-9-]/g, '') || 'nobody';
    let set = skillSets.get(key);
    if (!set) skillSets.set(key, (set = new SharedSkills(path.join(config.dataDir, 'skills', key))));
    return set;
  };
  const ownerOf = (agent: Agent) => accounts.ownerOfAgent(agent.id);
  // Everyone brings their own Composio key. The key in Settings only serves admins who have none of their own.
  composio.keyFor = (agent) => {
    const owner = ownerOf(agent);
    if (!owner) return null;
    return accounts.composioKey(owner) ?? (accounts.user(owner)?.role === 'admin' ? settings.composioKey() : null);
  };
  const composioAllowed = (agent: Agent) => composio.enabled(agent);
  const imageGen = overrides.imageGen ?? new CodexImageGen(docker, { image: config.image, log });
  const mcpAuth = new McpAuth({ store, log, fetchFn: overrides.fetchImpl });
  const runs = new RunManager({
    store,
    bus,
    computer,
    settings,
    log,
    mcpConfig: mcpBuilder({ config, store, composio, log, mcpAuth, composioAllowed }),
    sharedSkills: (agent) => {
      const owner = ownerOf(agent);
      return owner ? skillsFor(owner) : null;
    },
    codexAuth: {
      get: (agent) => {
        const owner = ownerOf(agent);
        return owner ? accounts.codexAuth(owner) : null;
      },
      save: (agent, authJson) => {
        const owner = ownerOf(agent);
        if (owner) accounts.saveCodexAuth(owner, authJson);
      },
    },
    codexBin: overrides.codexBin,
  });
  const scheduler = new Scheduler({ store, bus, runs, log });
  const voice = overrides.voice ?? new DockerVoice(docker, { log, fetchImpl: overrides.fetchImpl });
  const channels = new ChannelManager({
    voice,
    store,
    bus,
    runs,
    computer,
    settings,
    log,
    dataDir: config.dataDir,
    connectors: overrides.connectors,
    fetchImpl: overrides.fetchImpl,
  });

  const teams = new TeamManager({ store, bus, runs, log });
  const workspaces = new WorkspaceManager({ store, bus, computer, runs, scheduler, channels, log });
  const storyboards = new StoryboardManager({ store, bus, computer, runs, settings, log, dataDir: config.dataDir });
  const videoModels = new VideoModels({ store, composio, log });

  const lastError = new Map<string, string | null>();
  const status = async (agent: Agent): Promise<AgentStatus> => {
    const s = await computer.status(agent);
    if (s.error) lastError.set(agent.id, s.error);
    return {
      agentId: agent.id,
      container: s.container,
      health: s.health,
      desktopPort: s.desktopPort,
      startedAt: s.startedAt,
      busy: runs.busy(agent.id),
      queued: runs.queued(agent.id),
      lastError: lastError.get(agent.id) ?? null,
    };
  };

  let building: Promise<boolean> | null = null;
  const buildImage = () => {
    if (building) return building;
    building = new Promise<boolean>((resolve) => {
      const dir = path.resolve('docker/agent');
      log.info({ component: 'image' }, `Building ${config.image}`);
      const child = docker.spawn(['build', '-t', config.image, dir]);
      const forward = (chunk: Buffer) => {
        for (const line of chunk.toString('utf8').split('\n')) if (line.trim()) bus.emit({ type: 'image_build', line });
      };
      child.stdout.on('data', forward);
      child.stderr.on('data', forward);
      child.on('close', (code) => {
        const ok = code === 0;
        log[ok ? 'info' : 'error']({ component: 'image', code }, ok ? 'Agent image built' : 'Agent image build failed');
        bus.emit({ type: 'image_build', line: ok ? 'Build finished.' : `Build failed (exit ${code}).`, done: true, ok });
        building = null;
        resolve(ok);
      });
    });
    return building;
  };

  const platform: Platform = {
    config,
    store,
    bus,
    log,
    docker,
    computer,
    settings,
    composio,
    mcpAuth,
    runs,
    scheduler,
    skillsFor,
    accounts,
    feedback: new Feedback(store),
    imageGen,
    channels,
    teams,
    workspaces,
    storyboards,
    videoModels,
    status,
    imageReady: () => docker.imageExists(config.image).catch(() => false),
    buildImage,
    voice,
    calls: new WhatsAppCalls({
      store,
      computer,
      voice,
      log,
      settings,
      codexAuth: (agent) => {
        const owner = ownerOf(agent);
        return owner ? accounts.codexAuth(owner) : null;
      },
    }),
    capacity: new Capacity({ store, computer, settings, accounts, log, bus, busy: (id) => runs.busy(id) || runs.queued(id) > 0 }),
    monitor: undefined as unknown as HealthMonitor,
    logFile: path.join(config.dataDir, 'logs', 'opendeck.log'),
  };
  platform.monitor = new HealthMonitor(platform);
  runs.capacity = platform.capacity;
  runs.onStatusChange = (agentId) => {
    const agent = store.agent(agentId);
    if (agent) void status(agent).then((s) => bus.emit({ type: 'status', status: s })).catch(() => undefined);
  };
  return platform;
}
