use super::{mobile_lock::IdleMinutes, AppState, MobileLock};
use serde::Serialize;
use std::{
    fs,
    io::{Read, Write},
    path::PathBuf,
    time::Instant,
};

const FILE_NAME: &str = "idle-minutes";
const SAVE_ERROR: &str = "Could not save idle timeout";

#[derive(Serialize)]
pub(crate) struct IdleTimeout {
    epoch: u64,
    minutes: u8,
}

impl AppState {
    pub(super) fn load(config_dir: Option<PathBuf>) -> Self {
        let mut lock = MobileLock::default();
        // The entire setting is one ASCII digit. Reject trailing bytes.
        let saved = config_dir.as_ref().and_then(|dir| {
            let file = fs::File::open(dir.join(FILE_NAME)).ok()?;
            let mut value = String::new();
            file.take(2).read_to_string(&mut value).ok()?;
            if value.len() != 1 {
                return None;
            }
            IdleMinutes::new(value.parse().ok()?)
        });
        if let Some(minutes) = saved {
            lock.set_idle_minutes(minutes, Instant::now());
        }
        Self {
            lock: lock.into(),
            config_dir,
            settings_writer: Default::default(),
        }
    }

    pub(super) fn idle_timeout(&self) -> Result<IdleTimeout, String> {
        self.with(|lock| IdleTimeout {
            epoch: lock.epoch(),
            minutes: lock.idle_minutes(),
        })
    }

    pub(super) fn save_idle_timeout(&self, epoch: u64, minutes: u8) -> Result<(), String> {
        let choice = IdleMinutes::new(minutes).ok_or("Invalid idle timeout")?;
        let dir = self.config_dir.as_ref().ok_or(SAVE_ERROR)?;
        // Staging and syncing must not block background or idle transitions.
        let _writer = self.settings_writer.lock().map_err(|_| SAVE_ERROR)?;
        fs::create_dir_all(dir).map_err(|_| SAVE_ERROR)?;
        let path = dir.join(FILE_NAME);
        let pending = path.with_extension("tmp");
        let _ = fs::remove_file(&pending);
        let mut file = fs::File::create_new(&pending).map_err(|_| SAVE_ERROR)?;
        let written = write!(file, "{minutes}").and_then(|_| file.sync_all());
        drop(file);
        let result = written.map_err(|_| SAVE_ERROR.to_owned()).and_then(|_| {
            self.with(|lock| {
                if !lock.is_unlocked(Instant::now()) || lock.epoch() != epoch {
                    return Err("Session changed".to_owned());
                }
                fs::rename(&pending, path).map_err(|_| SAVE_ERROR)?;
                lock.set_idle_minutes(choice, Instant::now());
                Ok(())
            })?
        });
        if result.is_err() {
            let _ = fs::remove_file(pending);
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "passshare-idle-{}-{:?}",
                std::process::id(),
                std::thread::current().id()
            ));
            fs::create_dir(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    fn open(state: &AppState) -> u64 {
        state
            .with(|lock| {
                lock.set_account(Some("a"));
                assert!(lock.unlock(lock.begin_unlock(), Instant::now()));
                lock.epoch()
            })
            .unwrap()
    }

    #[test]
    fn restart_restores_only_minutes_and_applies_them_to_the_first_unlock() {
        let dir = TestDir::new();
        let start = || AppState::load(Some(dir.0.clone()));
        let state = start();
        assert_eq!(state.idle_timeout().unwrap().minutes, 5);
        let epoch = open(&state);
        for minutes in [1, 2, 5] {
            state.save_idle_timeout(epoch, minutes).unwrap();
            assert_eq!(state.idle_timeout().unwrap().minutes, minutes);
            let restored = start();
            assert_eq!(restored.idle_timeout().unwrap().minutes, minutes);
            assert!(!restored.status(Instant::now()).unwrap().unlocked);
            open(&restored);
            let deadline = Instant::now() + Duration::from_secs(u64::from(minutes) * 60);
            assert!(!restored.status(deadline).unwrap().unlocked);
        }
    }

    #[test]
    fn unknown_storage_defaults_to_five_and_invalid_or_stale_writes_do_not_replace_a_choice() {
        let dir = TestDir::new();
        let start = || AppState::load(Some(dir.0.clone()));
        for invalid in ["", "0", "3", "10", "1.5", "1\n2", "unknown"] {
            fs::write(dir.0.join(FILE_NAME), invalid).unwrap();
            assert_eq!(start().idle_timeout().unwrap().minutes, 5);
        }
        let state = start();
        let epoch = open(&state);
        state.save_idle_timeout(epoch, 1).unwrap();
        for invalid in [0, 3, 4, 6, 255] {
            assert!(state.save_idle_timeout(epoch, invalid).is_err());
        }
        state.with(|lock| lock.background()).unwrap();
        assert!(state
            .save_idle_timeout(state.idle_timeout().unwrap().epoch, 5)
            .is_err());
        state.with(|lock| lock.resume()).unwrap();
        open(&state);
        assert!(state.save_idle_timeout(epoch, 5).is_err());
        assert_eq!(state.idle_timeout().unwrap().minutes, 1);
        assert_eq!(start().idle_timeout().unwrap().minutes, 1);
    }

    #[test]
    fn shortening_locks_immediately_and_a_late_extension_is_rejected() {
        let dir = TestDir::new();
        let state = AppState::load(Some(dir.0.clone()));
        let open_in_past = || {
            state
                .with(|lock| {
                    lock.set_account(Some("a"));
                    let past = Instant::now() - Duration::from_secs(61);
                    assert!(lock.unlock(lock.begin_unlock(), past));
                    lock.epoch()
                })
                .unwrap()
        };
        let epoch = open_in_past();
        state.save_idle_timeout(epoch, 1).unwrap();
        let status = state.status(Instant::now()).unwrap();
        assert!(!status.unlocked);
        assert_eq!(status.epoch, epoch + 1);

        let epoch = open_in_past();
        assert!(state.save_idle_timeout(epoch, 5).is_err());
        assert!(!state.status(Instant::now()).unwrap().unlocked);
        assert_eq!(state.idle_timeout().unwrap().minutes, 1);
        assert!(!dir.0.join(FILE_NAME).with_extension("tmp").exists());
    }

    #[test]
    fn write_failure_keeps_the_previous_deadline() {
        let dir = TestDir::new();
        let state = AppState::load(Some(dir.0.clone()));
        let epoch = open(&state);
        state.save_idle_timeout(epoch, 1).unwrap();
        fs::create_dir(dir.0.join(FILE_NAME).with_extension("tmp")).unwrap();
        assert!(state.save_idle_timeout(epoch, 5).is_err());
        assert_eq!(state.idle_timeout().unwrap().minutes, 1);
        let restart = AppState::load(Some(dir.0.clone()));
        assert_eq!(restart.idle_timeout().unwrap().minutes, 1);
        assert!(
            !state
                .status(Instant::now() + Duration::from_secs(60))
                .unwrap()
                .unlocked
        );
    }
}
