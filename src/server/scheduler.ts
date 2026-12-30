import { Cron } from 'croner';
import type { Logger } from 'pino';
import type { Bus } from './bus.ts';
import type { Store } from './db.ts';
import type { RunManager } from './runner.ts';
import { schedulePrompt } from './prompt.ts';
import type { Run, Schedule } from '../shared/types.ts';

export function validateCron(expression: string, timezone?: string | null): Date | null {
  const job = new Cron(expression, { paused: true, timezone: timezone || undefined });
  const next = job.nextRun();
  job.stop();
  return next;
}

/** Fires each agent's recurring tasks into a dedicated chat for that schedule. */
export class Scheduler {
  private jobs = new Map<string, Cron>();

  constructor(
    private deps: { store: Store; bus: Bus; runs: RunManager; log: Logger },
  ) {}

  start() {
    for (const schedule of this.deps.store.schedules()) this.sync(schedule);
  }

  stop() {
    for (const job of this.jobs.values()) job.stop();
    this.jobs.clear();
  }

  sync(schedule: Schedule) {
    this.jobs.get(schedule.id)?.stop();
    this.jobs.delete(schedule.id);
    if (!schedule.enabled) {
      this.deps.store.updateSchedule(schedule.id, { nextRunAt: null });
      return;
    }
    try {
      const job = new Cron(
        schedule.cron,
        { timezone: schedule.timezone || undefined, protect: true, catch: true },
        () => { this.fire(schedule.id); },
      );
      this.jobs.set(schedule.id, job);
      const updated = this.deps.store.updateSchedule(schedule.id, { nextRunAt: job.nextRun()?.getTime() ?? null });
      this.deps.bus.emit({ type: 'schedule', schedule: updated });
    } catch (error) {
      this.deps.log.error({ component: 'scheduler', scheduleId: schedule.id, err: error }, 'Invalid schedule');
    }
  }

  remove(id: string) {
    this.jobs.get(id)?.stop();
    this.jobs.delete(id);
  }

  fire(id: string): Run | null {
    const { store, runs, log, bus } = this.deps;
    const schedule = store.schedule(id);
    if (!schedule || !schedule.enabled) return null;
    const agent = store.agent(schedule.agentId);
    if (!agent) return null;
    let run: Run;
    try {
      const thread =
        store.findThread(agent.id, 'schedule', schedule.id) ??
        store.createThread(agent.id, `⏱ ${schedule.name}`, 'schedule', schedule.id);
      run = runs.enqueue({
        agentId: agent.id,
        threadId: thread.id,
        prompt: schedulePrompt(schedule.name, schedule.prompt),
        display: { role: 'system', author: 'Schedule', content: `Scheduled task: ${schedule.name}\n\n${schedule.prompt}` },
        trigger: 'schedule',
        triggerRef: schedule.id,
      });
    } catch (error) {
      log.error({ component: 'scheduler', agentId: agent.id, scheduleId: schedule.id, err: error }, 'Schedule failed to start');
      return null;
    }
    // The run exists even if recording the schedule time fails. Retrying would duplicate it.
    try {
      const updated = store.updateSchedule(schedule.id, {
        lastRunAt: Date.now(),
        nextRunAt: this.jobs.get(schedule.id)?.nextRun()?.getTime() ?? null,
      });
      bus.emit({ type: 'schedule', schedule: updated });
      log.info({ component: 'scheduler', agentId: agent.id, scheduleId: schedule.id }, `Schedule fired: ${schedule.name}`);
    } catch (error) {
      log.error({ component: 'scheduler', scheduleId: schedule.id, runId: run.id, err: error }, 'Could not update schedule after enqueue');
    }
    return run;
  }
}
