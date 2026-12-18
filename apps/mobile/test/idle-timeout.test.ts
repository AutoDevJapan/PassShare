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
