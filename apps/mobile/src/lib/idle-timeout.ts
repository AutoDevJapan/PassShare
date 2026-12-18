import { invoke } from "@tauri-apps/api/core";

export const IDLE_MINUTES = [1, 2, 5] as const;
export type IdleMinutes = (typeof IDLE_MINUTES)[number];
export type IdleTimeout = { epoch: number; minutes: IdleMinutes };

function checkMinutes(value: unknown): asserts value is IdleMinutes {
  if (!IDLE_MINUTES.some(minutes => minutes === value)) {
    throw new RangeError("Invalid idle timeout");
  }
}

// Keep keyboard edits in order even when a user closes and reopens Settings.
let pendingWrite = Promise.resolve();

export async function getIdleTimeout(): Promise<IdleTimeout> {
  await pendingWrite;
  const setting = await invoke<IdleTimeout>("native_idle_timeout");
  checkMinutes(setting?.minutes);
  if (!Number.isSafeInteger(setting.epoch) || setting.epoch < 0) {
    throw new RangeError("Invalid session epoch");
  }
  return setting;
}

// Use the epoch from the original read so a delayed edit cannot cross a lock.
export async function setIdleTimeout(epoch: number, minutes: unknown): Promise<void> {
  checkMinutes(minutes);
  const write = pendingWrite.then(() => invoke<void>("native_set_idle_timeout", { epoch, minutes }));
  pendingWrite = write.catch(() => undefined);
  return write;
}
