#[cfg(unix)]
use super::super::{PROTOCOL, Stream};
use super::*;
#[cfg(unix)]
use crate::frame::{self, EVENT, Frame, REQUEST, RESULT};

#[test]
fn recovery_does_not_extend_the_original_linger() {
    let day = 86_400_000;
    assert_eq!(remaining(7, 7), Duration::from_secs(86_400));
    assert_eq!(remaining(7, day + 6), Duration::from_millis(1));
    assert_eq!(remaining(7, day + 7), Duration::ZERO);
    assert_eq!(remaining(7, day + 8), Duration::ZERO);
}

#[cfg(unix)]
fn finished_holder(scope: &str, id: &str) -> (Arc<Holder>, PathBuf, String, Listener) {
    let folder = place::scope_folder(scope, true).unwrap().unwrap();
    let file = place::job_file_id(scope, id);
    let claim = jobs::claim(&folder, &file).unwrap().unwrap();
    let listener = Listener::bind(&folder, &file, scope).unwrap();
    fs::write(
        place::metadata(&folder, &file),
        json!({"id": id, "scope": scope, "fileId": file, "holder": std::process::id(), "state": "exited"})
            .to_string(),
    )
    .unwrap();
    let (events, _messages) = mpsc::channel();
    let holder = Arc::new(Holder {
        folder: folder.clone(),
        file: file.clone(),
        scope: scope.to_string(),
        claim: Mutex::new(claim),
        relinquished: AtomicBool::new(false),
        log_path: folder.join("job.log").to_string_lossy().into_owned(),
        log: None,
        state: Mutex::new(State {
            job: json!({"id": id, "state": "exited", "endedAt": now(), "end": 0, "exitCode": 0, "error": null}),
            sending: 0,
            connections: 0,
            delivery: Delivery::Serving,
            closing: false,
        }),
        changed: Condvar::new(),
        events,
        claim_retries: AtomicUsize::new(0),
        finish_hook: Mutex::new(None),
        remove_commit_hook: Mutex::new(None),
    });
    (holder, folder, file, listener)
}

#[cfg(unix)]
#[test]
fn failed_metadata_rename_removes_its_draft() {
    let scope = place::new_id();
    let (holder, folder, file, _listener) = finished_holder(&scope, "failed-rename");
    let metadata = place::metadata(&folder, &file);
    fs::remove_file(&metadata).unwrap();
    fs::create_dir(&metadata).unwrap();
    let result = holder.persist(&holder.state.lock().unwrap());
    let draft_exists = place::metadata_draft(&folder, &file).exists();
    fs::remove_dir_all(folder).unwrap();
    assert!(result.is_err());
    assert!(!draft_exists);
}

#[cfg(unix)]
#[test]
fn repair_retries_terminal_publication_while_the_old_record_is_present() {
    let scope = place::new_id();
    let (holder, folder, file, mut listener) = finished_holder(&scope, "terminal-retry");
    let draft = place::metadata_draft(&folder, &file);
    fs::create_dir(&draft).unwrap();
    holder.finish("exited", None, None);
    assert_eq!(
        jobs::metadata(&folder, &file).unwrap().unwrap()["endedAt"],
        Value::Null
    );
    fs::remove_dir(&draft).unwrap();

    assert!(repair_job_socket(&holder, &mut listener));
    let saved = jobs::metadata(&folder, &file).unwrap().unwrap();
    assert_eq!(saved["state"], "failed");
    assert!(saved["endedAt"].is_u64());
    assert!(holder.state.lock().unwrap().delivery == Delivery::Draining);
    fs::remove_dir_all(folder).unwrap();
}

#[cfg(unix)]
#[test]
fn finished_attachment_reaps_its_disconnect_watcher_with_the_peer_still_open() {
    let scope = place::new_id();
    let id = "attachment";
    let (holder, folder, _, _listener) = finished_holder(&scope, id);
    {
        let mut state = holder.state.lock().unwrap();
        state.job["state"] = json!("running");
        state.job["endedAt"] = Value::Null;
    }
    let (stream, mut peer) = Stream::pair();
    peer.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let (done, finished) = mpsc::channel();
    thread::spawn({
        let holder = holder.clone();
        move || {
            connection(&holder, stream);
            drop(holder);
            let _ = done.send(());
        }
    });
    frame::write_frame(
        &mut peer,
        &Frame::new(
            REQUEST,
            1,
            json!({"protocol":PROTOCOL,"scope":scope,"id":id,"op":"attach","output":false}),
        ),
    )
    .unwrap();
    let attached = frame::read_frame(&mut peer).unwrap().unwrap();
    holder.finish("exited", None, None);
    let result = frame::read_frame(&mut peer).unwrap().unwrap();
    finished.recv_timeout(Duration::from_secs(5)).unwrap();
    let owners = Arc::strong_count(&holder);
    drop(peer);
    fs::remove_dir_all(folder).unwrap();
    assert_eq!(attached.kind, EVENT);
    assert_eq!(result.kind, RESULT);
    assert_eq!(owners, 1, "the watcher is still holding the job and socket");
}

#[cfg(unix)]
#[test]
fn removal_reclaims_a_missing_claim_after_exit() {
    let scope = place::new_id();
    let (holder, folder, file, _listener) = finished_holder(&scope, "finished");
    let claim = place::claim(&folder, &file);
    let metadata = place::metadata(&folder, &file);
    fs::remove_file(&claim).unwrap();
    holder.remove().unwrap();
    assert!(!folder.exists());
    assert!(!claim.exists());
    assert!(!metadata.exists());
    assert!(matches!(holder.ensure_claim(), ClaimState::Lost));
    assert!(!folder.exists());
}

#[cfg(unix)]
#[test]
fn removal_retries_a_temporary_claim_lock_without_holding_state() {
    let scope = place::new_id();
    let id = "removal-contended";
    let (holder, folder, file, _listener) = finished_holder(&scope, id);
    let claim_path = place::claim(&folder, &file);
    let metadata_path = place::metadata(&folder, &file);
    fs::remove_file(&claim_path).unwrap();
    let temporary = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&claim_path)
        .unwrap();
    temporary.try_lock().unwrap();
    let state = holder.state.lock().unwrap();
    let removing = {
        let holder = holder.clone();
        thread::spawn(move || holder.remove_within(Duration::from_secs(5)))
    };
    let observer = {
        let holder = holder.clone();
        let folder = folder.clone();
        let claim_path = claim_path.clone();
        thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(2);
            while holder.claim_retries.load(Ordering::SeqCst) == 0 {
                assert!(
                    Instant::now() < deadline,
                    "removal did not retry the contended claim"
                );
                thread::yield_now();
            }
            assert!(folder.exists());
            assert!(claim_path.exists());
            drop(temporary);
        })
    };
    observer.join().unwrap();
    drop(state);
    removing.join().unwrap().unwrap();
    assert!(holder.state.lock().unwrap().closing);
    assert!(!folder.exists());
    assert!(!claim_path.exists());
    assert!(!metadata_path.exists());
    assert!(matches!(holder.ensure_claim(), ClaimState::Lost));
    assert!(!folder.exists());
}

#[cfg(unix)]
#[test]
fn removal_returns_ebusy_without_closing_when_claim_stays_locked() {
    let scope = place::new_id();
    let id = "removal-busy";
    let (holder, folder, file, _listener) = finished_holder(&scope, id);
    let claim_path = place::claim(&folder, &file);
    let metadata_path = place::metadata(&folder, &file);
    fs::remove_file(&claim_path).unwrap();
    let temporary = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&claim_path)
        .unwrap();
    temporary.try_lock().unwrap();
    let error = holder.remove_within(Duration::from_millis(50)).unwrap_err();
    assert_eq!(error.code, "EBUSY");
    assert!(!holder.state.lock().unwrap().closing);
    assert!(!holder.relinquished.load(Ordering::SeqCst));
    assert!(folder.exists());
    assert!(claim_path.exists());
    assert_eq!(
        fs::read_to_string(&metadata_path).unwrap(),
        json!({"id": id, "scope": scope, "fileId": file, "holder": std::process::id(), "state": "exited"})
            .to_string()
    );
    assert!(matches!(holder.ensure_claim(), ClaimState::Retry));
    drop(temporary);
    holder.remove().unwrap();
    assert!(!folder.exists());
    assert!(!claim_path.exists());
    assert!(!metadata_path.exists());
}

#[cfg(unix)]
#[test]
fn removal_rolls_back_closing_when_post_drain_claim_check_stays_busy() {
    let scope = place::new_id();
    let id = "removal-recheck-busy";
    let (holder, folder, file, _listener) = finished_holder(&scope, id);
    let claim_path = place::claim(&folder, &file);
    let metadata_path = place::metadata(&folder, &file);
    holder.state.lock().unwrap().sending = 1;
    let (release_tx, release_rx) = mpsc::channel();
    let locker = {
        let holder = holder.clone();
        let claim_path = claim_path.clone();
        thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                if holder.state.try_lock().is_ok_and(|state| state.closing) {
                    break;
                }
                assert!(
                    Instant::now() < deadline,
                    "removal did not commit to closing"
                );
                thread::sleep(Duration::from_millis(1));
            }
            fs::remove_file(&claim_path).unwrap();
            let temporary = OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .open(&claim_path)
                .unwrap();
            temporary.try_lock().unwrap();
            holder.state.lock().unwrap().sending = 0;
            holder.changed.notify_all();
            let _ = release_rx.recv();
            drop(temporary);
        })
    };
    let error = holder.remove_within(Duration::from_millis(50)).unwrap_err();
    assert_eq!(error.code, "EBUSY");
    {
        let state = holder.state.lock().unwrap();
        assert!(!state.closing);
        assert_eq!(state.sending, 0);
    }
    assert!(!holder.relinquished.load(Ordering::SeqCst));
    assert!(folder.exists());
    assert!(claim_path.exists());
    assert!(metadata_path.exists());
    let _ = release_tx.send(());
    locker.join().unwrap();
    holder.remove().unwrap();
    assert!(!folder.exists());
    assert!(!claim_path.exists());
    assert!(!metadata_path.exists());
}

#[cfg(unix)]
#[test]
fn removal_reports_a_claim_io_error_without_acknowledging() {
    let scope = place::new_id();
    let id = "removal-claim-io";
    let (holder, folder, file, _listener) = finished_holder(&scope, id);
    let claim_path = place::claim(&folder, &file);
    let metadata_path = place::metadata(&folder, &file);
    let record = fs::read_to_string(&metadata_path).unwrap();
    fs::remove_file(&claim_path).unwrap();
    fs::create_dir(&claim_path).unwrap();
    assert!(matches!(holder.ensure_claim(), ClaimState::Error(_)));
    let error = holder.remove_within(Duration::from_millis(50)).unwrap_err();
    assert_eq!(error.code, "EISDIR");
    assert!(!holder.state.lock().unwrap().closing);
    assert!(!holder.relinquished.load(Ordering::SeqCst));
    assert!(folder.exists());
    assert!(claim_path.is_dir());
    assert_eq!(fs::read_to_string(&metadata_path).unwrap(), record);
    fs::remove_dir_all(folder).unwrap();
}

#[cfg(unix)]
#[test]
fn removal_claim_io_error_rolls_back_closing_and_preserves_metadata() {
    let scope = place::new_id();
    let id = "removal-recheck-io";
    let (holder, folder, file, _listener) = finished_holder(&scope, id);
    let claim_path = place::claim(&folder, &file);
    let metadata_path = place::metadata(&folder, &file);
    let record = fs::read_to_string(&metadata_path).unwrap();
    holder.state.lock().unwrap().sending = 1;
    let blocker = {
        let holder = holder.clone();
        let claim_path = claim_path.clone();
        thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                if holder.state.try_lock().is_ok_and(|state| state.closing) {
                    break;
                }
                assert!(
                    Instant::now() < deadline,
                    "removal did not commit to closing"
                );
                thread::sleep(Duration::from_millis(1));
            }
            fs::remove_file(&claim_path).unwrap();
            fs::create_dir(&claim_path).unwrap();
            {
                let mut state = holder.state.lock().unwrap();
                state.sending = 0;
            }
            holder.changed.notify_all();
        })
    };
    let error = holder.remove_within(Duration::from_millis(50)).unwrap_err();
    blocker.join().unwrap();
    assert_eq!(error.code, "EISDIR");
    {
        let state = holder.state.lock().unwrap();
        assert!(!state.closing);
        assert_eq!(state.sending, 0);
    }
    assert!(!holder.relinquished.load(Ordering::SeqCst));
    assert!(folder.exists());
    assert!(claim_path.is_dir());
    assert_eq!(fs::read_to_string(&metadata_path).unwrap(), record);
    fs::remove_dir_all(folder).unwrap();
}

#[cfg(unix)]
#[test]
fn finish_preserves_terminal_state_when_the_claim_check_errors() {
    let scope = place::new_id();
    let id = "terminal-claim-io";
    let (holder, folder, file, _listener) = finished_holder(&scope, id);
    let claim_path = place::claim(&folder, &file);
    let metadata_path = place::metadata(&folder, &file);
    let record = fs::read_to_string(&metadata_path).unwrap();
    fs::remove_file(&claim_path).unwrap();
    fs::create_dir(&claim_path).unwrap();
    let (done, finished) = mpsc::channel();
    let finishing = {
        let holder = holder.clone();
        thread::spawn(move || {
            holder.finish("failed", None, Some("original job error".into()));
            let _ = done.send(());
        })
    };
    finished
        .recv_timeout(Duration::from_secs(2))
        .expect("finish spun on a claim I/O error");
    finishing.join().unwrap();
    {
        let state = holder.state.lock().unwrap();
        assert_eq!(state.job["state"], "failed");
        assert_eq!(state.job["error"], "original job error");
        assert!(state.job["endedAt"].is_u64());
    }
    assert_eq!(fs::read_to_string(&metadata_path).unwrap(), record);
    fs::remove_dir_all(folder).unwrap();
}

#[cfg(unix)]
#[test]
fn overlapping_removal_returns_ebusy_without_interrupting_the_owner() {
    let scope = place::new_id();
    let id = "removal-overlap";
    let (holder, folder, file, _listener) = finished_holder(&scope, id);
    let claim_path = place::claim(&folder, &file);
    let metadata_path = place::metadata(&folder, &file);
    holder.state.lock().unwrap().sending = 1;
    let first = {
        let holder = holder.clone();
        thread::spawn(move || holder.remove())
    };
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let closing = holder.state.lock().unwrap().closing;
        if closing {
            break;
        }
        assert!(Instant::now() < deadline, "removal did not start");
        thread::sleep(Duration::from_millis(1));
    }
    let error = holder.remove_within(Duration::from_millis(50)).unwrap_err();
    assert_eq!(error.code, "EBUSY");
    assert!(holder.state.lock().unwrap().closing);
    {
        let mut state = holder.state.lock().unwrap();
        state.sending = 0;
    }
    holder.changed.notify_all();
    first.join().unwrap().unwrap();
    assert!(!folder.exists());
    assert!(!claim_path.exists());
    assert!(!metadata_path.exists());
}

#[cfg(unix)]
#[test]
fn competing_remove_observing_lost_defers_to_closing_owner() {
    let scope = place::new_id();
    let id = "removal-lost-closing";
    let (holder, folder, file, _listener) = finished_holder(&scope, id);
    let claim_path = place::claim(&folder, &file);
    let metadata_path = place::metadata(&folder, &file);
    let mut state = holder.state.lock().unwrap();
    state.closing = true;
    holder.relinquished.store(true, Ordering::SeqCst);
    let (reached_tx, reached_rx) = mpsc::channel();
    *holder.remove_commit_hook.lock().unwrap() = Some(reached_tx);
    let (done_tx, done_rx) = mpsc::channel();
    let removing = {
        let holder = holder.clone();
        thread::spawn(move || {
            let result = holder.remove_within(Duration::from_millis(50));
            let _ = done_tx.send(());
            result
        })
    };
    reached_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("removal did not observe Lost");
    assert!(
        matches!(
            done_rx.recv_timeout(Duration::from_millis(100)),
            Err(RecvTimeoutError::Timeout)
        ),
        "competing removal completed while the closing owner held state"
    );
    drop(state);
    let error = removing.join().unwrap().unwrap_err();
    assert_eq!(error.code, "EBUSY");
    assert!(folder.exists());
    assert!(claim_path.exists());
    assert!(metadata_path.exists());
    fs::remove_dir_all(folder).unwrap();
}

#[cfg(unix)]
#[test]
fn busy_removal_rollback_does_not_abandon_terminal_publication() {
    let scope = place::new_id();
    let id = "terminal-rollback";
    let (holder, folder, file, _listener) = finished_holder(&scope, id);
    let claim_path = place::claim(&folder, &file);
    let metadata_path = place::metadata(&folder, &file);
    fs::write(
        &metadata_path,
        json!({"id": id, "scope": scope, "fileId": file, "holder": std::process::id(), "state": "running", "endedAt": null})
            .to_string(),
    )
    .unwrap();
    {
        let mut state = holder.state.lock().unwrap();
        state.job["state"] = json!("running");
        state.job["endedAt"] = json!(now());
        state.sending = 1;
    }
    let removing = {
        let holder = holder.clone();
        thread::spawn(move || holder.remove_within(Duration::from_millis(50)))
    };
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if holder.state.lock().unwrap().closing {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "removal did not commit to closing"
        );
        thread::yield_now();
    }
    fs::remove_file(&claim_path).unwrap();
    let temporary = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&claim_path)
        .unwrap();
    temporary.try_lock().unwrap();
    let finishing = {
        let holder = holder.clone();
        thread::spawn(move || holder.finish("exited", None, None))
    };
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let closing = holder.state.lock().unwrap().closing;
        if closing && holder.claim_retries.load(Ordering::SeqCst) > 0 {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "finish did not retry the contended claim while closing"
        );
        thread::yield_now();
    }
    {
        let mut state = holder.state.lock().unwrap();
        state.sending = 0;
    }
    holder.changed.notify_all();
    let error = removing.join().unwrap().unwrap_err();
    assert_eq!(error.code, "EBUSY");
    assert!(!holder.state.lock().unwrap().closing);
    assert!(!holder.relinquished.load(Ordering::SeqCst));
    assert!(folder.exists());
    assert_eq!(
        jobs::metadata(&folder, &file).unwrap().unwrap()["state"],
        "running"
    );
    drop(temporary);
    finishing.join().unwrap();
    let saved = jobs::metadata(&folder, &file).unwrap().unwrap();
    assert_eq!(saved["state"], "exited");
    assert!(saved["endedAt"].is_u64());
    fs::remove_dir_all(folder).unwrap();
}

#[cfg(unix)]
#[test]
fn socket_repair_continues_after_busy_removal_rolls_back() {
    let scope = place::new_id();
    let id = "repair-rollback";
    let (holder, folder, file, mut listener) = finished_holder(&scope, id);
    let claim_path = place::claim(&folder, &file);
    let metadata_path = place::metadata(&folder, &file);
    let socket_path = folder.join(format!("{file}.sock"));
    holder.state.lock().unwrap().sending = 1;
    let removing = {
        let holder = holder.clone();
        thread::spawn(move || holder.remove_within(Duration::from_millis(50)))
    };
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if holder.state.lock().unwrap().closing {
            break;
        }
        assert!(Instant::now() < deadline, "removal did not start");
        thread::yield_now();
    }
    fs::remove_file(&socket_path).unwrap();
    fs::remove_file(&metadata_path).unwrap();
    fs::remove_file(&claim_path).unwrap();
    let temporary = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&claim_path)
        .unwrap();
    temporary.try_lock().unwrap();
    // Repair skips provisional closing instead of exiting serve.
    assert!(repair_job_socket(&holder, &mut listener));
    assert!(!listener.in_place(&folder, &file));
    assert!(!metadata_path.exists());
    {
        let mut state = holder.state.lock().unwrap();
        state.sending = 0;
    }
    holder.changed.notify_all();
    let error = removing.join().unwrap().unwrap_err();
    assert_eq!(error.code, "EBUSY");
    assert!(!holder.state.lock().unwrap().closing);
    assert!(!holder.relinquished.load(Ordering::SeqCst));
    drop(temporary);
    // Once removal rolls back, the same serve loop repairs the listener and metadata.
    let deadline = Instant::now() + Duration::from_secs(5);
    while !listener.in_place(&folder, &file) {
        assert!(repair_job_socket(&holder, &mut listener));
        assert!(
            Instant::now() < deadline,
            "socket was not repaired after removal rolled back"
        );
        thread::sleep(Duration::from_millis(1));
    }
    assert!(listener.in_place(&folder, &file));
    assert!(metadata_path.exists());
    assert!(matches!(holder.ensure_claim(), ClaimState::Owned));
    fs::remove_dir_all(folder).unwrap();
}

#[cfg(unix)]
#[test]
fn committed_removal_cannot_be_resurrected_by_terminal_publication() {
    let scope = place::new_id();
    let id = "no-resurrect";
    let (holder, folder, file, _listener) = finished_holder(&scope, id);
    let claim_path = place::claim(&folder, &file);
    let metadata_path = place::metadata(&folder, &file);
    let draft_path = place::metadata_draft(&folder, &file);
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    *holder.finish_hook.lock().unwrap() = Some(FinishHook {
        entered: entered_tx,
        release: release_rx,
    });
    let (reached_tx, reached_rx) = mpsc::channel();
    *holder.remove_commit_hook.lock().unwrap() = Some(reached_tx);
    let finishing = {
        let holder = holder.clone();
        thread::spawn(move || holder.finish("exited", None, None))
    };
    entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("finish did not reach publication hook");
    let (done_tx, done_rx) = mpsc::channel();
    let removing = {
        let holder = holder.clone();
        thread::spawn(move || {
            let result = holder.remove();
            let _ = done_tx.send(());
            result
        })
    };
    reached_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("removal did not reach the commit boundary");
    let completed_while_paused = matches!(done_rx.recv_timeout(Duration::from_millis(100)), Ok(()));
    let _ = release_tx.send(());
    finishing.join().unwrap();
    removing.join().unwrap().unwrap();
    assert!(
        !completed_while_paused,
        "removal completed while publication held state"
    );
    assert!(holder.relinquished.load(Ordering::SeqCst));
    assert!(!folder.exists());
    assert!(!metadata_path.exists());
    assert!(!draft_path.exists());
    assert!(!claim_path.exists());
    assert!(matches!(holder.ensure_claim(), ClaimState::Lost));
    assert!(!folder.exists());
    {
        let state = holder.state.lock().unwrap();
        assert_eq!(state.job["state"], "exited");
        assert!(state.job["error"].is_null());
    }
}

#[cfg(unix)]
#[test]
fn removal_leaves_a_replacement_holders_record() {
    let scope = place::new_id();
    let (holder, folder, file, _listener) = finished_holder(&scope, "replaced");
    let claim_path = place::claim(&folder, &file);
    let metadata_path = place::metadata(&folder, &file);
    fs::remove_file(&claim_path).unwrap();
    let replacement = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&claim_path)
        .unwrap();
    replacement.try_lock().unwrap();
    let record = json!({"id": "replaced", "scope": scope, "fileId": file, "holder": 987654, "state": "running"})
        .to_string();
    fs::write(&metadata_path, &record).unwrap();
    holder.remove().unwrap();
    assert!(folder.exists());
    assert!(claim_path.exists());
    assert_eq!(fs::read_to_string(&metadata_path).unwrap(), record);
    drop(replacement);
    fs::remove_dir_all(folder).unwrap();
}

#[cfg(unix)]
fn dead_pid() -> u32 {
    let mut child = {
        let _spawn = sys::spawn_guard();
        std::process::Command::new("sh")
            .args(["-c", "exit 0"])
            .spawn()
            .unwrap()
    };
    child.wait().unwrap();
    child.id()
}

#[cfg(unix)]
#[test]
fn reclaim_rejects_a_dead_foreign_holder_record() {
    let scope = place::new_id();
    let id = "dead-replacement";
    let (holder, folder, file, listener) = finished_holder(&scope, id);
    let claim_path = place::claim(&folder, &file);
    let metadata_path = place::metadata(&folder, &file);
    fs::remove_file(&claim_path).unwrap();
    let dead_pid = dead_pid();
    fs::write(&claim_path, format!("{dead_pid}\n")).unwrap();
    let record = json!({
        "id": id,
        "scope": scope,
        "fileId": file,
        "holder": dead_pid,
        "state": "running",
        "endedAt": null
    })
    .to_string();
    fs::write(&metadata_path, &record).unwrap();
    holder.finish("exited", None, None);
    holder.remove().unwrap();
    assert!(folder.exists());
    assert_eq!(fs::read_to_string(&metadata_path).unwrap(), record);
    assert_eq!(
        fs::read_to_string(&claim_path).unwrap(),
        format!("{dead_pid}\n")
    );
    assert!(listener.in_place(&folder, &file));
    // A fresh holder can still recover the dead replacement's record.
    assert!(jobs::claim(&folder, &file).unwrap().is_some());
    fs::remove_dir_all(folder).unwrap();
}

#[cfg(unix)]
#[test]
fn a_foreign_holder_permanently_relinquishes_repair() {
    let scope = place::new_id();
    let id = "relinquished";
    let (holder, folder, file, listener) = finished_holder(&scope, id);
    let claim_path = place::claim(&folder, &file);
    let metadata_path = place::metadata(&folder, &file);
    fs::remove_file(&claim_path).unwrap();
    let dead_pid = dead_pid();
    let replacement = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&claim_path)
        .unwrap();
    replacement.try_lock().unwrap();
    fs::write(
        &metadata_path,
        json!({"id": id, "scope": scope, "fileId": file, "holder": dead_pid, "state": "running"})
            .to_string(),
    )
    .unwrap();
    // A repair cycle observes the foreign holder and relinquishes its claim for good.
    assert!(matches!(holder.ensure_claim(), ClaimState::Lost));
    // B finishes or is cancelled and removed while A stays alive.
    place::remove(&folder, &file);
    drop(replacement);
    assert!(!folder.exists());
    // A's next repair cycle, persistence, and removal do not resurrect its record.
    assert!(matches!(holder.ensure_claim(), ClaimState::Lost));
    {
        let state = holder.state.lock().unwrap();
        assert!(holder.persist(&state).is_err());
    }
    assert!(!folder.exists());
    assert!(!claim_path.exists());
    assert!(!metadata_path.exists());
    holder.remove().unwrap();
    assert!(!folder.exists());
    assert!(!listener.in_place(&folder, &file));
}

#[cfg(unix)]
#[test]
fn temporary_claim_lock_contention_does_not_relinquish_repair() {
    let scope = place::new_id();
    let id = "contended";
    let (holder, folder, file, _listener) = finished_holder(&scope, id);
    let claim_path = place::claim(&folder, &file);
    fs::remove_file(&claim_path).unwrap();
    let temporary = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&claim_path)
        .unwrap();
    temporary.try_lock().unwrap();
    // The claim is briefly locked while the record still names this holder: retry, do not relinquish.
    assert!(matches!(holder.ensure_claim(), ClaimState::Retry));
    assert!(!holder.relinquished.load(Ordering::SeqCst));
    drop(temporary);
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match holder.ensure_claim() {
            ClaimState::Owned => break,
            ClaimState::Error(error) => panic!("claim I/O error: {}", error.message),
            ClaimState::Retry => {
                assert!(
                    Instant::now() < deadline,
                    "claim was not repaired after temporary contention cleared"
                );
                thread::sleep(Duration::from_millis(5));
            }
            ClaimState::Lost => panic!("temporary contention relinquished the claim"),
        }
    }
    assert!(holder.owns_claim());
    fs::remove_dir_all(folder).unwrap();
}

#[cfg(unix)]
#[test]
fn terminal_publication_retries_a_temporary_claim_lock() {
    let scope = place::new_id();
    let id = "terminal-contended";
    let (holder, folder, file, _listener) = finished_holder(&scope, id);
    let claim_path = place::claim(&folder, &file);
    let metadata_path = place::metadata(&folder, &file);
    fs::remove_file(&claim_path).unwrap();
    fs::write(
        &metadata_path,
        json!({"id": id, "scope": scope, "fileId": file, "holder": std::process::id(), "state": "running", "endedAt": null})
            .to_string(),
    )
    .unwrap();
    let temporary = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&claim_path)
        .unwrap();
    temporary.try_lock().unwrap();
    let release = thread::spawn(move || {
        thread::sleep(Duration::from_millis(100));
        drop(temporary);
    });
    holder.finish("exited", None, None);
    release.join().unwrap();
    let saved = jobs::metadata(&folder, &file).unwrap().unwrap();
    assert_eq!(saved["state"], "exited");
    assert!(saved["endedAt"].is_u64());
    assert!(holder.owns_claim());
    fs::remove_dir_all(folder).unwrap();
}

#[cfg(unix)]
#[test]
#[ignore = "subprocess helper for the clean-exit claim lock regression"]
fn clean_exit_wait_for_stop() {
    let Some(stop) = std::env::var_os("PI_ENV_TEST_STOP") else {
        return;
    };
    if let Some(ready) = std::env::var_os("PI_ENV_TEST_READY") {
        fs::write(ready, b"ready").unwrap();
    }
    let stop = PathBuf::from(stop);
    while !stop.exists() {
        thread::sleep(Duration::from_millis(5));
    }
}

#[cfg(unix)]
#[test]
fn clean_exit_retries_terminal_publication_while_the_claim_lock_is_held() {
    let scope = place::new_id();
    let id = "clean-exit";
    let folder = place::scope_folder(&scope, true).unwrap().unwrap();
    let file = place::job_file_id(&scope, id);
    let claim = jobs::claim(&folder, &file).unwrap().unwrap();
    let _listener = Listener::bind(&folder, &file, &scope).unwrap();
    let log_path = folder.join("job.log");
    let log_path_string = log_path.to_string_lossy().into_owned();
    let log = open_log(&log_path_string, LogMode::New).unwrap();
    let job = json!({
        "id": id,
        "scope": scope,
        "fileId": file,
        "holder": std::process::id(),
        "pid": null,
        "state": "starting",
        "startedAt": now(),
        "endedAt": null,
        "end": 0,
        "logPath": log_path_string,
        "exitCode": null,
        "signal": null,
        "error": null
    });
    fs::write(place::metadata(&folder, &file), job.to_string()).unwrap();
    let (events, messages) = mpsc::channel();
    let holder = Arc::new(Holder {
        folder: folder.clone(),
        file: file.clone(),
        scope: scope.clone(),
        claim: Mutex::new(claim),
        relinquished: AtomicBool::new(false),
        log_path: log_path_string,
        log: Some(Mutex::new(log)),
        state: Mutex::new(State {
            job,
            sending: 0,
            connections: 0,
            delivery: Delivery::Serving,
            closing: false,
        }),
        changed: Condvar::new(),
        events,
        claim_retries: AtomicUsize::new(0),
        finish_hook: Mutex::new(None),
        remove_commit_hook: Mutex::new(None),
    });
    let stop = folder.join("stop");
    let ready = folder.join("ready");
    let executable = std::env::current_exe().unwrap();
    let request = jobs::validate(&json!({
        "op": "jobStart",
        "id": id,
        "scope": scope,
        "cwd": folder.to_string_lossy(),
        "logPath": log_path.to_string_lossy(),
        "argv": [executable.to_string_lossy(), "--ignored", "clean_exit_wait_for_stop"],
        "env": {
            "PI_ENV_TEST_STOP": stop.to_string_lossy(),
            "PI_ENV_TEST_READY": ready.to_string_lossy(),
        }
    }))
    .unwrap();
    let running = launch(&holder, request).unwrap();
    for _ in 0..500 {
        if ready.exists() {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    assert!(ready.exists(), "clean-exit helper did not start");
    let claim_path = place::claim(&folder, &file);
    fs::remove_file(&claim_path).unwrap();
    let temporary = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&claim_path)
        .unwrap();
    temporary.try_lock().unwrap();
    let collecting = {
        let holder = holder.clone();
        thread::spawn(move || collect(&holder, running, messages))
    };
    let (seen_tx, seen_rx) = mpsc::channel();
    let waiter = {
        let holder = holder.clone();
        thread::spawn(move || {
            let state = holder.state.lock().unwrap();
            let state = holder.changed.wait_while(state, |s| !s.ended()).unwrap();
            let job = state.job.clone();
            drop(state);
            let _ = seen_tx.send(job);
        })
    };
    fs::write(&stop, b"go").unwrap();
    let observed = seen_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("a status waiter stayed blocked by the temporary claim lock");
    assert_eq!(observed["state"], "exited");
    let readable = Instant::now() + Duration::from_secs(5);
    while holder.state.try_lock().is_err() {
        assert!(
            Instant::now() < readable,
            "status readers stayed blocked by the temporary claim lock"
        );
        thread::sleep(Duration::from_millis(1));
    }
    let unpublished = jobs::metadata(&folder, &file).unwrap().unwrap();
    assert_eq!(unpublished["state"], "running");
    drop(temporary);
    collecting.join().unwrap();
    waiter.join().unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let saved = jobs::metadata(&folder, &file).unwrap().unwrap();
        if saved["state"] == "exited" {
            assert_eq!(saved["exitCode"], 0);
            assert!(saved["error"].is_null());
            break;
        }
        assert!(
            Instant::now() < deadline,
            "terminal metadata was not published after the temporary claim lock released"
        );
        thread::sleep(Duration::from_millis(5));
    }
    assert!(holder.owns_claim());
    fs::remove_dir_all(folder).unwrap();
}

#[cfg(unix)]
#[test]
fn dropping_a_claim_unlocks_it_while_a_fork_still_holds_the_file() {
    let scope = place::new_id();
    let folder = place::scope_folder(&scope, true).unwrap().unwrap();
    let file = place::job_file_id(&scope, "test");
    let claim = jobs::claim(&folder, &file).unwrap().unwrap();
    // Like a child between fork and exec, this duplicate shares the open file description.
    let inherited = claim.try_clone().unwrap();
    assert!(jobs::claim(&folder, &file).unwrap().is_none());
    drop(claim);
    let reclaimed = jobs::claim(&folder, &file).unwrap();
    drop(inherited);
    fs::remove_dir_all(folder).unwrap();
    assert!(reclaimed.is_some());
}

#[cfg(unix)]
#[test]
fn recovery_cannot_claim_a_live_holder_while_its_socket_is_missing() {
    let scope = place::new_id();
    let folder = place::scope_folder(&scope, true).unwrap().unwrap();
    let file = place::job_file_id(&scope, "test");
    let pid = std::process::id();
    let stamp = sys::process_stamp(pid).unwrap();
    let claim = |stamp| {
        let meta = json!({"holder": pid, "holderStamp": stamp});
        fs::write(place::metadata(&folder, &file), meta.to_string()).unwrap();
        jobs::claim(&folder, &file).unwrap().is_some()
    };
    assert!(!claim(stamp));
    assert!(claim(stamp - 1));
    // Legacy records have only a PID. It can belong to an unrelated process after a restart.
    fs::write(
        place::metadata(&folder, &file),
        json!({"holder": pid}).to_string(),
    )
    .unwrap();
    let can_recover = jobs::claim(&folder, &file).unwrap().is_some();
    let _listener = Listener::bind(&folder, &file, &scope).unwrap();
    assert!(jobs::claim(&folder, &file).unwrap().is_none());
    fs::remove_dir_all(folder).unwrap();
    assert!(can_recover);
}

#[cfg(target_os = "linux")]
#[test]
fn recovery_claims_a_dead_holder_before_its_pid_is_reaped() {
    let scope = place::new_id();
    let folder = place::scope_folder(&scope, true).unwrap().unwrap();
    let file = place::job_file_id(&scope, "test");
    let mut child = std::process::Command::new("true").spawn().unwrap();
    let pid = child.id();
    let observation = (|| -> io::Result<_> {
        sys::wait_for_exit(&mut child)?; // WNOWAIT keeps the exited child's PID reserved.
        let stamp = sys::process_stamp(pid)
            .ok_or_else(|| io::Error::other("unreaped holder lost its birth stamp"))?;
        let meta = json!({"holder": pid, "holderStamp": stamp});
        fs::write(place::metadata(&folder, &file), meta.to_string())?;
        let claim = jobs::claim(&folder, &file).map_err(|error| io::Error::other(error.message))?;
        Ok((sys::process_alive(pid), claim.is_some()))
    })();
    let status = child.wait();
    let cleanup = fs::remove_dir_all(folder);

    assert!(status.unwrap().success());
    cleanup.unwrap();
    let (unreaped, dead_claim) = observation.unwrap();
    assert!(unreaped, "the dead holder's pinned PID disappeared");
    assert!(dead_claim, "recovery deferred to a dead holder");
}

#[cfg(unix)]
#[test]
fn metadata_failure_preserves_the_callers_log() {
    let scope = place::new_id();
    let folder = place::scope_folder(&scope, true).unwrap().unwrap();
    let file = place::job_file_id(&scope, "test");
    let log = folder.join("previous.log");
    fs::write(&log, b"previous output").unwrap();
    // Force the initial record write to fail before any user process can start.
    fs::create_dir(place::metadata_draft(&folder, &file)).unwrap();
    let request = json!({"op":"jobStart","id":"test","scope":scope,"cwd":folder,"command":"true","logPath":log});
    let error = run(folder.clone(), &file, request).unwrap_err();
    let contents = fs::read(&log).unwrap();
    fs::remove_dir_all(folder).unwrap();
    assert_eq!(error.code, "spawn_error");
    assert_eq!(contents, b"previous output");
}

#[cfg(unix)]
#[test]
fn the_command_cannot_run_if_recording_its_pid_fails() {
    let prefix = std::env::temp_dir().join("pi-job-uncommitted-");
    let folder = sys::mkdtemp(&prefix.to_string_lossy()).unwrap();
    let launch = Launch {
        cwd: &folder,
        env: &Default::default(),
        inherit_env: true,
    };
    let result = sys::spawn_merged(
        "sh",
        &["-c".into(), "touch ran".into()],
        &launch,
        Input::Null,
        |pid| {
            assert!(sys::process_stamp(pid).is_some());
            Err(io::Error::other("metadata write failed"))
        },
    );
    let error = result.err().unwrap();
    assert_eq!(error.to_string(), "metadata write failed");
    assert!(!std::path::Path::new(&folder).join("ran").exists());
    fs::remove_dir(folder).unwrap();
}

#[cfg(unix)]
#[test]
fn slow_log_write_does_not_discard_buffered_bytes_after_exit() {
    let (read, mut write) = sys::pipe().unwrap();
    write.write_all(b"first").unwrap();
    let exited = AtomicBool::new(false);
    let mut output = Vec::new();
    let mut writer = Some(write);
    sys::drain_pipe(read, &AtomicBool::new(false), &exited, |data| {
        output.extend_from_slice(data);
        if let Some(mut write) = writer.take() {
            write.write_all(b"last").unwrap();
            drop(write);
            exited.store(true, Ordering::SeqCst);
            // Model a filesystem write outlasting an entire idle interval.
            thread::sleep(Duration::from_millis(150));
        }
        true
    });
    assert_eq!(output, b"firstlast");
}

#[cfg(unix)]
#[test]
fn orphan_cleanup_reaches_the_session_after_its_leader_is_reaped() {
    let cwd = sys::tmpdir();
    let launch = Launch {
        cwd: &cwd,
        env: &Default::default(),
        inherit_env: true,
    };
    let mut stamp = None;
    let (mut child, _, mut pipe) = sys::spawn_merged(
        "sh",
        &["-c".into(), "sleep 10 & echo ready".into()],
        &launch,
        Input::Null,
        |pid| {
            stamp = sys::process_stamp(pid);
            Ok(())
        },
    )
    .unwrap();
    let pid = child.id();
    assert!(child.wait().unwrap().success());
    let mut data = [0; 6];
    io::Read::read_exact(&mut pipe, &mut data).unwrap();
    assert_eq!(&data, b"ready\n");
    sys::end_orphan(pid, stamp.unwrap());
    let start = Instant::now();
    assert_eq!(io::Read::read(&mut pipe, &mut data).unwrap(), 0);
    assert!(start.elapsed() < Duration::from_secs(5));
}

#[cfg(unix)]
#[test]
fn fresh_serve_spawn_failure_cleans_up_holder_files() {
    let scope = place::new_id();
    let id = "serve-spawn-fail";
    let folder = place::scope_folder(&scope, true).unwrap().unwrap();
    let file = place::job_file_id(&scope, id);
    let log = folder.join("job.log");
    let request = json!({
        "op": "jobStart",
        "id": id,
        "scope": scope,
        "cwd": folder,
        "command": "true",
        "logPath": log
    });
    let err = run_with_serve_spawner(folder.clone(), &file, request, |_| {
        Err(io::Error::other("simulated serve spawn failure"))
    })
    .unwrap_err();
    assert_eq!(err.code, "spawn_error");
    assert!(!place::claim(&folder, &file).exists());
    assert!(!place::metadata(&folder, &file).exists());
    assert!(!folder.join(format!("{file}.sock")).exists());
    let _ = fs::remove_dir_all(&folder);
}

#[cfg(unix)]
#[test]
fn linger_retries_contended_claim_without_holding_state_and_exits_when_lost() {
    let scope = place::new_id();
    let id = "linger-retry";
    let (holder, folder, file, _listener) = finished_holder(&scope, id);
    let claim_path = place::claim(&folder, &file);
    let metadata_path = place::metadata(&folder, &file);
    fs::remove_file(&claim_path).unwrap();
    let temporary = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&claim_path)
        .unwrap();
    temporary.try_lock().unwrap();

    let lingering = {
        let holder = holder.clone();
        thread::spawn(move || linger(&holder))
    };

    // `linger` retries shortly on `ClaimState::Retry` instead of sleeping 24h, without holding `holder.state`.
    let deadline = Instant::now() + Duration::from_secs(5);
    while holder.claim_retries.load(Ordering::SeqCst) < 2 {
        assert!(
            Instant::now() < deadline,
            "linger did not retry contended claim promptly"
        );
        // Locking `holder.state` stays responsive while linger retries `ensure_claim`.
        let _state = holder.state.lock().unwrap();
        drop(_state);
        thread::sleep(Duration::from_millis(5));
    }

    // Atomically replace metadata with a foreign holder so the next retry observes `ClaimState::Lost` and exits promptly.
    let draft_path = place::metadata_draft(&folder, &file);
    fs::write(
        &draft_path,
        json!({"id": id, "scope": scope, "fileId": file, "holder": 987_654, "state": "running"})
            .to_string(),
    )
    .unwrap();
    fs::rename(&draft_path, &metadata_path).unwrap();
    drop(temporary);

    let (done_tx, done_rx) = mpsc::channel();
    thread::spawn(move || {
        lingering.join().unwrap().unwrap();
        let _ = done_tx.send(());
    });
    done_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("linger did not exit after claim became Lost");
    let _ = fs::remove_dir_all(&folder);
}
