// Whether an agent works through this tab: its commands (../live.ts
// handleCommand) run here. While one ran in the last AGENT_WORKING_MS, the
// tab tells the others in a cloud scene's room (./cloudLive.ts, the `agent`
// of its "state"), and they mark this person "agent working here".

import { createStore } from "../externalStore";

/** a tab counts as an agent's for this long after the agent's last command */
export const AGENT_WORKING_MS = 120_000;

/** an agent's last command at `lastAt` (0: none yet): is it working through this tab at `now`? */
export const agentWorking = (lastAt: number, now: number) => lastAt > 0 && now - lastAt < AGENT_WORKING_MS;

/** commands that don't count as working here (the health check, asked on its own) */
const NOT_WORK: ReadonlySet<string> = new Set(["status"]);

const lastCommand = createStore<number>(0);

export const agentActivity = {
  /** an agent's command of this type runs in this tab now */
  note(type: string, now = Date.now()) {
    if (!NOT_WORK.has(type)) {
      lastCommand.set(now);
    }
  },
  /** an agent worked through this tab lately */
  working: (now = Date.now()) => agentWorking(lastCommand.get(), now),
  subscribe: lastCommand.subscribe,
};
