import { useI18n } from "@shared/i18n/I18nProvider";
import { LanguageSwitcher } from "@shared/ui/LanguageSwitcher";
import { getIdleTimeout, IDLE_MINUTES, setIdleTimeout, type IdleMinutes, type IdleTimeout } from "../lib/idle-timeout";
import { clearAppPin } from "../lib/app-lock";
import { isBiometricAvailable, isSecureStorageAvailable } from "../lib/secure-storage";
import { useAuthSession } from "../hooks/useAuthSession";
import { useMobileLabels } from "../hooks/useMobileLabels";
import { useEffect, useRef, useState } from "react";

function IdleTimeoutSelect() {
  const { t } = useI18n();
  const [saved, setSaved] = useState<IdleTimeout | null>(null);
  const [pending, setPending] = useState<IdleMinutes | null>(null);
  const [error, setError] = useState<"read" | "write" | null>(null);
  const revision = useRef(0);

  useEffect(() => {
    let active = true;
    void getIdleTimeout().then(
      setting => { if (active) setSaved(setting); },
      () => { if (active) setError("read"); },
    );
    return () => { active = false; };
  }, []);

  async function change(value: string) {
    const minutes = IDLE_MINUTES.find(option => String(option) === value);
    if (!saved || !minutes) return;
    const edit = ++revision.current;
    setError(null);
    setPending(minutes);
    try {
      await setIdleTimeout(saved.epoch, minutes);
      setSaved({ epoch: saved.epoch, minutes });
    } catch {
      if (edit === revision.current) setError("write");
    } finally {
      if (edit === revision.current) setPending(null);
    }
  }

  return (
    <>
      <label className="ps-label ps-label--full">
        {t("mobile.settings.idleLock")}
        <select
          className="ps-input"
          disabled={!saved}
          aria-busy={pending !== null || (!saved && !error)}
          value={pending ?? saved?.minutes ?? ""}
          onChange={event => void change(event.currentTarget.value)}
        >
          {!saved && <option value="">—</option>}
          {IDLE_MINUTES.map(minutes => (
            <option key={minutes} value={minutes}>{t(`mobile.settings.idleLock.${minutes}`)}</option>
          ))}
        </select>
      </label>
      {error && (
        <p className="ps-error" role="alert">
          {error === "read" ? t("mobile.settings.idleLock.readFailed") : t("mobile.settings.idleLock.saveFailed")}
        </p>
      )}
    </>
  );
}

export function SettingsPanel() {
  const { t } = useI18n();
  const labels = useMobileLabels();
  const { user, logout, lockGeneration } = useAuthSession();
  const [biometric, setBiometric] = useState(false);
  const [secureStorage, setSecureStorage] = useState(true);

  useEffect(() => {
    void isBiometricAvailable().then(setBiometric);
    void isSecureStorageAvailable().then(setSecureStorage);
  }, []);

  async function handleLogout() {
    await clearAppPin();
    await logout();
  }

  return (
    <section className="mobile-panel">
      <header className="mobile-panel__header">
        <h1 className="ps-heading-2">{labels.settingsTitle}</h1>
        {user ? (
          <p className="mobile-panel__lead">
            {t("session.signedInAs")}: {user.email}
          </p>
        ) : null}
      </header>

      <div className="mobile-settings ps-card">
        <LanguageSwitcher variant="select" />
        <p>
          {labels.settingsBiometric}: {biometric ? "✓" : "—"}
        </p>
        <p>
          {labels.settingsSecureStorage}: {secureStorage ? "✓" : "—"}
        </p>
        {secureStorage ? null : (
          <p className="ps-error" role="alert">
            {labels.settingsSecureStorageUnavailable}
          </p>
        )}
        <IdleTimeoutSelect key={lockGeneration} />
        <p className="mobile-settings__stub">{labels.autofillStub}</p>
        <p className="mobile-settings__stub">{labels.shareStub}</p>
        <button type="button" className="ps-button ps-button--full" onClick={() => void handleLogout()}>
          {labels.settingsLogout}
        </button>
      </div>
    </section>
  );
}
