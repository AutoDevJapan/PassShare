import { expect, test } from "@playwright/test";
import { createRequire } from "node:module";
import path from "node:path";

test.use({ viewport: { width: 390, height: 844 }, locale: "ja-JP" });

test("mobile settings keep the native lock choice across edits, failures and relocks", async ({ page }) => {
  // Serve the mobile bundle from memory, without a running backend or device.
  const root = path.resolve("apps/mobile");
  const { build } = createRequire(path.join(root, "package.json"))("vite");
  const origin = "https://mobile.test";
  const { output } = await build({
    root, logLevel: "error", build: { write: false },
    define: { "import.meta.env.VITE_API_BASE_URL": JSON.stringify(origin) },
  });
  const session = { refreshToken: "fixture", connectAccessToken: "fixture", connectExpiresAt: "2099-01-01" };
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/auth/me") return route.fulfill({ json: { user: { id: "test", email: "demo@example.com" } } });
    if (url.pathname === "/api/auth/token/refresh") return route.fulfill({ json: session });
    if (url.pathname === "/v1/vaults") return route.fulfill({ json: [] });
    const file = output.find((item: { fileName: string }) => item.fileName === (url.pathname.slice(1) || "index.html"));
    if (!file) return route.abort();
    const contentType = file.type === "chunk" ? "text/javascript" : file.fileName.endsWith(".css") ? "text/css" : "text/html";
    return route.fulfill({ contentType: contentType + "; charset=utf-8", body: file.code ?? file.source });
  });

  let epoch = 0;
  let unlocked = false;
  let minutes = 5;
  let failRead = false;
  let failWrite = false;
  let rejectedStaleWrite = false;
  let delayed: Promise<void> | undefined;
  let shortenToExpired = false;
  let stalePoll: { epoch: number; unlocked: boolean } | undefined;
  let activity = 0;
  const edits: number[] = [];
  await page.exposeFunction("mobileInvoke", async (cmd: string, args: { epoch: number; minutes: number }) => {
    switch (cmd) {
      case "plugin:biometry|status": return { isAvailable: true };
      case "plugin:biometry|get_data": return { data: JSON.stringify(session) };
      case "plugin:biometry|set_data":
      case "plugin:biometry|remove_data": return;
      case "native_session_status": return stalePoll ?? { epoch, unlocked };
      case "native_account": return { epoch, unlocked, accepted: args.epoch === epoch, changed: false };
      case "native_begin_unlock": return epoch;
      case "native_complete_unlock":
        if (args.epoch !== epoch) throw new Error("stale unlock");
        unlocked = true;
        return { epoch: ++epoch, unlocked };
      case "native_activity": activity++; return unlocked;
      case "native_idle_timeout":
        if (failRead) throw new Error("read failed");
        return { minutes, epoch };
      case "native_set_idle_timeout":
        edits.push(args.minutes);
        await delayed;
        if (!unlocked || args.epoch !== epoch) {
          rejectedStaleWrite = true;
          throw new Error("session changed");
        }
        if (failWrite) throw new Error("save failed");
        minutes = args.minutes;
        if (shortenToExpired) {
          // The event alone must close Settings, even with a late open poll.
          stalePoll = { epoch, unlocked };
          unlocked = false;
          await page.evaluate(payload => {
            window.dispatchEvent(new CustomEvent("passshare-locked", { detail: payload }));
          }, { epoch: ++epoch, unlocked });
        }
        return;
      default: throw new Error("Unexpected command: " + cmd);
    }
  });
  await page.addInitScript(() => {
    type Handler = (event: { payload: unknown }) => void;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        transformCallback: (handler: Handler) => handler,
        invoke(cmd: string, args: { event: string; handler: Handler }) {
          if (cmd === "plugin:event|listen") {
            window.addEventListener(args.event, event => args.handler({ payload: (event as CustomEvent).detail }));
            return Promise.resolve(1);
          }
          return Reflect.get(window, "mobileInvoke")(cmd, args);
        },
      },
    });
  });

  await page.clock.install();
  await page.goto(origin);
  const lock = page.locator(".mobile-panel--lock");
  await lock.locator("input").first().fill("123456");
  await lock.locator("input").last().fill("123456");
  await lock.locator("button[type=submit]").click();
  const settings = page.getByRole("button", { name: "設定", exact: true });
  await settings.click();
  const language = page.getByLabel("言語切替");
  const idle = page.getByLabel("無操作でロック");
  await expect(idle).toHaveValue("5");
  await expect(idle.locator("option")).toHaveText(["1分", "2分", "5分"]);
  expect((await idle.boundingBox())!.width).toBe((await language.boundingBox())!.width);
  await expect(page.locator(".mobile-settings > p:has(+ label)")).toContainText("セキュアストレージ");
  await expect(page.locator(".mobile-settings > label + .mobile-settings__stub").first()).toContainText("オートフィル");
  await language.focus();
  await page.keyboard.press("Tab");
  await expect(idle).toBeFocused();
  // Move past the native binding's one-second input throttle.
  await page.clock.fastForward(1100);
  const beforeArrow = activity;
  await page.keyboard.press("ArrowUp");
  await expect.poll(() => minutes).toBe(2);
  await expect(idle).toHaveValue("2");
  await expect(idle).toBeFocused();
  await expect.poll(() => activity).toBeGreaterThan(beforeArrow);
  await language.selectOption("en");
  await expect(page.getByLabel("Lock after inactivity")).toHaveValue("2");
  await page.getByLabel("Language").selectOption("ja");

  failWrite = true;
  await idle.selectOption("1");
  await expect(page.getByRole("alert")).toContainText("保存");
  await expect(idle).toHaveValue("2");
  failWrite = false;
  await idle.selectOption("1");
  await expect.poll(() => minutes).toBe(1);
  await expect(page.getByRole("alert")).toHaveCount(0);
  let release!: () => void;
  delayed = new Promise<void>(resolve => { release = resolve; });
  await idle.selectOption("5");
  await expect.poll(() => edits).toEqual([2, 1, 1, 5]);
  unlocked = false;
  epoch++;
  await expect(lock).toBeVisible();
  release();
  await expect.poll(() => rejectedStaleWrite).toBe(true);
  await expect(idle).toHaveCount(0);
  await expect(lock).toBeVisible();

  epoch = 0;
  await page.reload();
  await page.getByRole("button", { name: "生体認証で解除" }).click();
  failRead = true;
  await settings.click();
  await expect(page.getByRole("alert")).toContainText("読み込");
  await expect(idle).toBeDisabled();
  failRead = false;
  await page.getByRole("button", { name: "ボックス", exact: true }).click();
  await settings.click();
  await expect(idle).toHaveValue("1");
  expect(edits).toEqual([2, 1, 1, 5]);

  await idle.selectOption("5");
  await expect.poll(() => minutes).toBe(5);
  shortenToExpired = true;
  await idle.selectOption("2");
  await expect(lock).toBeVisible();
  await page.clock.fastForward(1100);
  await expect(lock).toBeVisible();
  await expect(idle).toHaveCount(0);
  expect(minutes).toBe(2);
});
