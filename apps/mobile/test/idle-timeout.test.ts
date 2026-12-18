import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { IDLE_MINUTES, getIdleTimeout, setIdleTimeout } from "../src/lib/idle-timeout.ts";

Object.assign(globalThis, { window: {} });
afterEach(clearMocks);

test("only the three minute choices and the original session epoch cross IPC", async () => {
  assert.deepEqual(IDLE_MINUTES, [1, 2, 5]);
  const writes: unknown[] = [];
  mockIPC((command, args) => {
    if (command === "native_idle_timeout") return { minutes: 2, epoch: 17 };
    assert.equal(command, "native_set_idle_timeout");
    writes.push(args);
  });
  const setting = await getIdleTimeout();
  assert.deepEqual(setting, { minutes: 2, epoch: 17 });
  for (const minutes of IDLE_MINUTES) await setIdleTimeout(setting.epoch, minutes);
  for (const invalid of [0, 3, 1.5, "1", null, NaN]) {
    await assert.rejects(setIdleTimeout(setting.epoch, invalid), RangeError);
  }
  assert.deepEqual(writes, IDLE_MINUTES.map(minutes => ({ epoch: 17, minutes })));
});

test("invalid replies and failed writes are never reported as saved", async () => {
  mockIPC(() => ({ minutes: 3, epoch: 1 }));
  await assert.rejects(getIdleTimeout(), RangeError);
  mockIPC(() => ({ minutes: 1 }));
  await assert.rejects(getIdleTimeout(), RangeError);
  mockIPC(() => { throw new Error("Session changed"); });
  await assert.rejects(setIdleTimeout(1, 5), /Session changed/);
});

test("rapid changes and reopening settings wait for earlier writes, even on failure", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  mockIPC(async (command, args) => {
    if (command === "native_idle_timeout") {
      calls.push("read");
      return { minutes: 1, epoch: 17 };
    }
    assert.ok(args && "minutes" in args);
    calls.push(String(args.minutes));
    if (args.minutes === 2) {
      await gate;
      throw new Error("save failed");
    }
  });
  const first = assert.rejects(setIdleTimeout(17, 2), /save failed/);
  const second = setIdleTimeout(17, 1);
  const read = getIdleTimeout();
  await Promise.resolve();
  assert.deepEqual(calls, ["2"]);
  release();
  await Promise.all([first, second, read]);
  assert.deepEqual(calls, ["2", "1", "read"]);
});
