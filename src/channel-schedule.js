import { businessDay } from "./channel-state.js";

export const DEFAULT_CHECKIN_TIME = "08:30";
const BEIJING_OFFSET_MS = 8 * 60 * 60_000;
const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/** Empty/missing values preserve the legacy daily time; invalid values never run early. */
export function channelCheckinTime(channel) {
  const value = channel?.options?.checkinTime;
  if (value == null || value === "") return DEFAULT_CHECKIN_TIME;
  return typeof value === "string" && TIME_PATTERN.test(value) ? value : null;
}

function channelKey(channel) {
  return JSON.stringify([channel.id || channel.name, channel.type, channel.baseUrl]);
}

/** Use the event timestamp, so delayed delivery still selects its intended minute. */
export async function planChannelSchedule(env, channels, scheduledTime) {
  if (!Number.isFinite(scheduledTime)) throw new Error("签到调度时间无效");
  const time = new Date(scheduledTime + BEIJING_OFFSET_MS).toISOString().slice(11, 16);
  const due = channels.filter(channel => channel.enabled !== false && channelCheckinTime(channel) === time);
  const empty = { channels: [], markStarted: async () => {} };
  // A delayed event from yesterday must not enqueue yesterday's tasks for today.
  if (!due.length || businessDay(scheduledTime) !== businessDay(Date.now())) return empty;
  const key = `checkin_schedule:${businessDay(scheduledTime)}:${time}`;
  const raw = await env.CHECKIN_KV.get(key);
  const recorded = raw ? JSON.parse(raw) : [];
  if (!Array.isArray(recorded)) throw new Error("签到调度记录无效");
  const started = new Set(recorded);
  const targets = due.filter(channel => !started.has(channelKey(channel)));
  return {
    channels: targets,
    // Persist before outbound requests: a redelivered event must not sign in twice.
    markStarted: async () => {
      if (!targets.length) return;
      for (const channel of targets) started.add(channelKey(channel));
      await env.CHECKIN_KV.put(key, JSON.stringify([...started]), { expirationTtl: 2 * 86400 });
    },
  };
}
