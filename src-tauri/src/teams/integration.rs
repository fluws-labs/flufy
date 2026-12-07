// Opt-in Windows test. tests/teams-engine.mjs supplies an isolated real OpenCode
// instance backed by loopback deterministic inference. No real account is used.
// Fallback protocol: `native_fallback_phase` below is driven by QA's
// tests/fallback-native.mjs. It uses the real engine, runner and on-disk store;
// only inference responses are deterministic. It is not a live-account/UI test.
use super::*;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

fn pending_test_permissions(app: &tauri::AppHandle) -> Vec<serde_json::Value> {
    crate::live::pending_permissions(app, None)
}

fn wait_for_live(app: &tauri::AppHandle) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !crate::live::connected(app) {
        assert!(Instant::now() < deadline, "OpenCode live event stream did not connect");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn wait_for_session_idle(app: &tauri::AppHandle, session: &str) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while crate::live::busy_sessions(app).iter().any(|(id, _)| id == session) {
        assert!(Instant::now() < deadline, "OpenCode session did not become idle: {session}");
        std::thread::sleep(Duration::from_millis(50));
    }
}
/// Contract for tests/fallback-native.mjs:
/// - GUILLE_FALLBACK_PHASE=prepare|resume|reopen; same GUILLE_FALLBACK_APP_ID
///   (com.guillecode.fallback-test-<unique>) and GUILLE_TEAM_TEST_REPO each phase.
/// - GUILLE_TEAM_TEST_ENGINE=http://127.0.0.1:<port>, normal fixture auth below.
/// - GUILLE_FALLBACK_REPORT=<absolute JSON path>; siblings `.initial.json` and
///   `.prepared.json` are durable gates, the base path is the final report.
/// - Provider openai exposes synthetic primary (variant high), secondary, tertiary.
///   Hold the FIRST primary inference until .initial.json exists. Then return
///   HTTP 429 usage_limit_reached. Secondary conversational continuation returns
///   {action:work,reply:"Empiezo",questions:[]}; secondary planning returns 429.
///   Tertiary plans two sequential worker tasks fallback-done/fallback-pending,
///   assigned to worker, owning their respective .effect files. Each executes
///   exactly one bash append and declares that exact observed command as check.
///   Hold pending's final inference AFTER its completed append until the harness
///   kills prepare and explicitly releases inference. Reviews/assessment/closeout
///   return valid approved contracts (uiRequired:false for this backend fixture).
/// - Wait for .prepared.json, kill ONLY prepare, release pending inference, wait
///   engine idle, run resume then reopen. Never kill/reuse the user's engine.
/// Assertions cover initial disk snapshot, message->Run linkage, two ordered
/// transitions, completed-task/session/attempt preservation, once-only appends,
/// restored original variant and untouched later chat model selection.
#[test]
#[ignore = "Run via node tests/fallback-native.mjs with deterministic local inference"]
fn native_fallback_phase() {
    let phase = std::env::var("GUILLE_FALLBACK_PHASE").expect("fallback phase");
    assert!(["prepare", "resume", "reopen"].contains(&phase.as_str()));
    let repo = std::env::var("GUILLE_TEAM_TEST_REPO").expect("fixture repository");
    let url = std::env::var("GUILLE_TEAM_TEST_ENGINE").expect("fixture engine");
    assert!(url.starts_with("http://127.0.0.1:"));
    let identifier = std::env::var("GUILLE_FALLBACK_APP_ID").expect("unique test app id");
    assert!(identifier.starts_with("com.guillecode.fallback-test-"));
    let report = std::env::var("GUILLE_FALLBACK_REPORT").expect("report path");
    assert!(std::path::Path::new(&report).is_absolute());
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = identifier;
    context.config_mut().app.windows.clear();
    let mut app = tauri::Builder::default().any_thread()
        .manage(crate::ServerState {
            child: Mutex::new(None),
            config: Mutex::new(Some(crate::ServerConfig { url, username:"opencode".into(), password:"qa-password".into(), worktree:repo.clone() })),
            project: Mutex::new(Some(repo.clone())), stopping: AtomicBool::new(false),
        }).manage(crate::updates::UpdatesState::default()).build(context).expect("fallback test runtime");
    crate::live::start(app.handle());
    wait_for_live(app.handle());
    start(app.handle());
    crate::approvals::start(app.handle());
    let handle = app.handle().clone();
    let (tx,rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| fallback_phase(&handle,&repo,&phase,&report)));
        let _ = tx.send(result);
    });
    let deadline = Instant::now() + Duration::from_secs(300);
    loop {
        app.run_iteration(|_,_|{});
        if let Ok(result) = rx.try_recv() { if let Err(error) = result { std::panic::resume_unwind(error); } break; }
        assert!(Instant::now() < deadline,"fallback phase timed out");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn fallback_phase(app: &AppHandle, repo: &str, phase: &str, report: &str) {
    use serde_json::json;
    let model = |name:&str| ModelRef { provider_id:"openai".into(),model_id:name.into() };
    let save = |suffix:&str,value:&serde_json::Value| {
        std::fs::write(format!("{report}{suffix}"),serde_json::to_string_pretty(value).unwrap()).unwrap();
    };
    let client = runner::test_client(app,repo).unwrap();
    let approve = || {
        for p in pending_test_permissions(app) {
            client.post(&format!("/permission/{}/reply",p["id"].as_str().unwrap()),json!({"reply":"once"})).unwrap();
        }
    };
    let deadline = Instant::now() + Duration::from_secs(240);
    let run_id = if phase == "prepare" {
        let mut team = domain::tests::team();
        team.project_root=repo.into(); team.allowed_repositories=vec![repo.into()]; team.max_parallel_tasks=1;
        team.members[0].model=model("primary"); team.members[0].variant=Some("high".into());
        let mut worker=team.members[0].clone(); worker.id="worker".into(); worker.role="Backend".into();
        worker.name="Worker".into(); worker.variant=None; worker.tools=vec!["read".into(),"write".into(),"bash".into()];
        team.members.push(worker);
        let team=teams_save(app.clone(),team).unwrap();
        let chat=team_chats_create(app.clone(),team.id).unwrap();
        team_fallback_models_set(app.clone(),vec![model("secondary"),model("tertiary")]).unwrap();
        team_chats_continuous(app.clone(),chat.id.clone(),true).unwrap();
        let reply=team_chat_send(app.clone(),chat.id.clone(),"QA-FALLBACK comprobar persistencia, cuota y recuperación sin repetir efectos".into(),None).unwrap();
        let initial=loop {
            let disk=read_db(&db(app).unwrap()).unwrap();
            let saved=disk.chats.iter().find(|c|c.id==chat.id).unwrap();
            let message=saved.messages.iter().find(|m|m.id==reply).unwrap();
            assert_eq!(message.status,"pending","initial conversation stopped before snapshot gate: {}",message.text);
            if message.session_id.is_some() {
                assert!(saved.runs.is_empty(),"fixture must gate first inference until initial report");
                let state=message.continuous_fallback.as_ref().expect("snapshot persisted before inference");
                assert_eq!(state.original_model,model("primary")); assert_eq!(state.current_model,model("primary"));
                assert_eq!(state.original_variant.as_deref(),Some("high")); assert_eq!(state.next_index,0);
                assert!(saved.messages.iter().find(|m|m.role=="user").unwrap().continuous_fallback.is_some());
                break json!({"chatId":chat.id,"replyId":reply,"sessionId":message.session_id,"snapshot":state});
            }
            assert!(Instant::now()<deadline,"initial message not persisted"); std::thread::sleep(Duration::from_millis(20));
        };
        // A later configuration update must not rewrite the accepted request.
        update(app,|store| {
            let c=store.chats.iter_mut().find(|c|c.id==chat.id).unwrap();
            c.team.members[0].model=model("tertiary"); c.team.members[0].variant=Some("later-choice".into()); Ok(())
        }).unwrap();
        team_fallback_models_set(app.clone(),vec![model("tertiary")]).unwrap();
        save(".initial.json",&initial);
        loop {
            approve();
            let disk=read_db(&db(app).unwrap()).unwrap(); let c=disk.chats.iter().find(|c|c.id==chat.id).unwrap();
            if let Some(r)=c.runs.last() {
                let state=r.continuous_fallback.as_ref().unwrap();
                assert_eq!(state.original_model,model("primary")); assert_eq!(state.original_variant.as_deref(),Some("high"));
                assert_eq!(state.candidates,vec![model("secondary"),model("tertiary")]);
                assert_eq!(c.messages.iter().find(|m|m.id==reply).unwrap().run_id.as_deref(),Some(r.id.as_str()));
                let source=c.messages.iter().find(|m|m.role=="user" && m.run_id.as_deref()==Some(r.id.as_str())).unwrap();
                assert_eq!(source.continuous_fallback.as_ref().unwrap().next_index,1,"Run must inherit preflight progress");
                assert_eq!(source.continuous_fallback.as_ref().unwrap().current_model,model("secondary"));
                let done=r.tasks.iter().find(|t|t.id=="fallback-done" && t.status=="completed");
                let pending=r.tasks.iter().find(|t|t.id=="fallback-pending");
                if let (Some(done),Some(pending))=(done,pending) {
                    if let Some(session)=pending.attempts.last().and_then(|a|a.session_id.as_ref()) {
                        let history=client.get_resilient(&format!("/session/{session}/message")).unwrap();
                        if !runner::observed_commands(&history).is_empty() && fallback::settled_tools(&history) {
                            assert_eq!(state.next_index,2); assert_eq!(state.current_model,model("tertiary"));
                            assert_eq!(r.configuration_changes.iter().filter(|change|change["kind"]=="continuousFallback").count(),1,
                                "the Run inherits candidate one and advances exactly once to candidate two");
                            assert_eq!(done.attempts.len(),1); assert_eq!(pending.attempts.len(),1);
                            save(".prepared.json",&json!({"runId":r.id,"chatId":chat.id,"replyId":reply,"snapshot":state,
                                "planSessionId":r.plan_session_id,"tasks":r.tasks,"initial":initial}));
                            // The harness kills this process only after this durable checkpoint.
                            loop { std::thread::sleep(Duration::from_secs(1)); }
                        }
                    }
                }
                assert!(!["failed","blocked","planning_blocked","completed"].contains(&r.status.as_str()),"unexpected fixture result: {:?}",r);
            }
            assert!(Instant::now()<deadline,"fallback checkpoint not reached"); std::thread::sleep(Duration::from_millis(50));
        }
    } else {
        let prepared:serde_json::Value=serde_json::from_str(&std::fs::read_to_string(format!("{report}.prepared.json")).unwrap()).unwrap();
        let id=prepared["runId"].as_str().unwrap().to_string();
        let before=run(app,&id).unwrap();
        assert_eq!(before.continuous_fallback.as_ref().unwrap().next_index,2);
        assert_eq!(before.plan_session_id.as_deref(),prepared["planSessionId"].as_str());
        let done=before.tasks.iter().find(|t|t.id=="fallback-done").unwrap();
        assert_eq!(serde_json::to_value(done).unwrap(),prepared["tasks"].as_array().unwrap().iter().find(|t|t["id"]=="fallback-done").unwrap().clone());
        if phase=="resume" { assert_eq!(before.status,"blocked"); control(app,&id,"retry").unwrap(); }
        else { assert_eq!(before.status,"completed"); }
        id
    };
    loop {
        approve(); let r=run(app,&run_id).unwrap();
        if !active(&r.status) {
            assert_eq!(r.status,"completed","{:?}",r);
            let disk=read_db(&db(app).unwrap()).unwrap(); let c=disk.chats.iter().find(|c|c.runs.iter().any(|r|r.id==run_id)).unwrap();
            let state=r.continuous_fallback.as_ref().unwrap(); assert!(state.restored);
            assert_eq!(state.current_model,model("primary")); assert_eq!(state.original_variant.as_deref(),Some("high"));
            assert_eq!(c.team.members[0].model,model("tertiary")); assert_eq!(c.team.members[0].variant.as_deref(),Some("later-choice"));
            let prepared:serde_json::Value=serde_json::from_str(&std::fs::read_to_string(format!("{report}.prepared.json")).unwrap()).unwrap();
            for t in &r.tasks {
                assert_eq!(t.status,"completed"); assert_eq!(t.attempts.len(),1);
                let prior=prepared["tasks"].as_array().unwrap().iter().find(|old|old["id"]==t.id).unwrap();
                assert_eq!(t.attempts[0].id,prior["attempts"][0]["id"].as_str().unwrap());
                assert_eq!(t.attempts[0].session_id.as_deref(),prior["attempts"][0]["sessionId"].as_str());
                let effects=std::fs::read_to_string(std::path::Path::new(repo).join(format!("{}.effect",t.id))).unwrap();
                assert_eq!(effects.lines().count(),1,"completed side effect replayed");
            }
            save(if phase=="reopen" {".reopened.json"} else {""},&json!({"phase":phase,"status":"completed","runId":r.id,
                "chatId":c.id,"snapshot":state,"tasks":r.tasks,"planSessionId":r.plan_session_id,
                "configurationChanges":r.configuration_changes,"chatLeadModel":c.team.members[0].model,"chatLeadVariant":c.team.members[0].variant,
                "effects":{"fallback-done":1,"fallback-pending":1},"initial":prepared["initial"]}));
            println!("FALLBACK_NATIVE_PHASE_OK {phase}"); break;
        }
        assert!(Instant::now()<deadline,"fallback recovery timed out: {:?}",r); std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
#[ignore = "Run via node tests/teams-engine.mjs (isolated OpenCode + Tauri + Git)"]
fn native_team_end_to_end() {
    let url = std::env::var("GUILLE_TEAM_TEST_ENGINE").expect("use tests/teams-engine.mjs");
    assert!(url.starts_with("http://127.0.0.1:"));
    let repo = std::env::var("GUILLE_TEAM_TEST_REPO").expect("isolated repository");
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = format!("com.guillecode.teams-test-{}", id());
    context.config_mut().app.windows.clear();
    let mut app = tauri::Builder::default()
        .any_thread()
        .manage(crate::ServerState {
            child: Mutex::new(None),
            config: Mutex::new(Some(crate::ServerConfig {
                url,
                username: "opencode".into(),
                password: "qa-password".into(),
                worktree: repo.clone(),
            })),
            project: Mutex::new(Some(repo.clone())),
            stopping: AtomicBool::new(false),
        })
        .manage(crate::updates::UpdatesState::default())
        .build(context)
        .expect("isolated Tauri runtime");
    crate::live::start(app.handle());
    wait_for_live(app.handle());
    start(app.handle());
    crate::approvals::start(app.handle());
    crate::approvals::approvals_set(app.handle().clone(), true);
    let data_dir = app.path().app_data_dir().unwrap();
    let handle = app.handle().clone();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if std::env::var("GUILLE_TEAM_TEST_PLAN_V2").as_deref() == Ok("1") {
                plan_v2_team_scenario(&handle,&repo);
                return;
            }
            if std::env::var("GUILLE_TEAM_TEST_CYCLE").as_deref() == Ok("1") || std::env::var("GUILLE_TEAM_TEST_HELP").as_deref() == Ok("1") || std::env::var("GUILLE_TEAM_TEST_SLOT").as_deref() == Ok("1") {
                circular_team_scenario(&handle, &repo);
                return;
            }
            if std::env::var("GUILLE_TEAM_TEST_AUTO").as_deref() == Ok("1") {
                automatic_team_scenario(&handle, &repo);
                return;
            }
            let bundled = catalog();
            let version = |id: &str| bundled.iter().filter(|s| s.id == id).map(|s| s.version).max().unwrap();
            let mut team = super::domain::tests::team();
            team.project_root = repo.clone();
            team.allowed_repositories = vec![repo.clone()];
            team.members[0].model.model_id = "qa-lead".into();
            team.members[0].skill_refs = vec![
                SkillRef {
                    id: "team-lead".into(),
                    version: version("team-lead"),
                },
                SkillRef {
                    id: "comportamientos".into(),
                    version: version("comportamientos"),
                },
            ];
            if let Ok(url) = std::env::var("GUILLE_TEAM_TEST_CAPTURE_URL") {
                team.evidence_targets=vec![serde_json::from_value(serde_json::json!({"id":"project","name":"Módulos del proyecto","url":url,"required":true})).unwrap()];
            }
            for (id, model) in [("backend", "qa-backend"), ("frontend", "qa-frontend")] {
                let mut employee = team.members[0].clone();
                employee.id = id.into();
                employee.role = id.into();
                employee.name = id.into();
                employee.model.model_id = model.into();
                employee.skill_refs = vec![
                    SkillRef {
                        id: if id == "backend" {
                            "backend"
                        } else {
                            "frontend"
                        }
                        .into(),
                        version: version(if id == "backend" { "backend" } else { "frontend" }),
                    },
                    SkillRef {
                        id: "security".into(),
                        version: version("security"),
                    },
                ];
                employee.tools = ["read", "glob", "grep", "write", "edit", "bash"]
                    .iter()
                    .map(|s| s.to_string())
                    .collect();
                team.members.push(employee);
            }
            let team = teams_save(handle.clone(), team).unwrap();
            let chat = team_chats_create(handle.clone(), team.id.clone()).unwrap();
            let run_id = team_runs_start(
                handle.clone(),
                chat.id.clone(),
                "Crear backend y frontend comprobables".into(),
            )
            .unwrap();
            let c = runner::test_client(&handle, &repo).unwrap();
            let timeout = std::env::var("GUILLE_TEAM_TEST_DEADLINE")
                .ok()
                .and_then(|value| value.parse().ok())
                .unwrap_or(300);
            let deadline = Instant::now() + Duration::from_secs(timeout);
            let result = loop {
                let r = run(&handle, &run_id).unwrap();
                // Exercise approvals through the live event stream in this isolated test.
                for p in pending_test_permissions(&handle) {
                    c.post(
                        &format!("/permission/{}/reply", p["id"].as_str().unwrap()),
                        serde_json::json!({"reply":"once"}),
                    )
                    .unwrap();
                }
                if !active(&r.status) {
                    break r;
                }
                assert!(Instant::now() < deadline, "native team timed out: {:?}", r);
                std::thread::sleep(Duration::from_millis(200));
            };
            assert_eq!(result.status, "completed", "{:?}", result);
            assert!(result.finished_at.is_some());
            assert!(result.closing_reviews.last().is_some_and(|r| matches!(r.status, ReviewStatus::Approved) && r.criteria_satisfied));
            let report: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(std::path::Path::new(&result.evidence_dir).join("resultado.json")).unwrap()).unwrap();
            assert_eq!(report["manualQaStatus"], "pending");
            let mut completed_store = read(&handle).unwrap();
            recover(&mut completed_store);
            assert_eq!(completed_store.chats[0].runs[0].status, "completed", "completed delivery must survive restart without manual approval");
            assert_eq!(
                result.tasks.len(),
                2,
                "unexpected deterministic plan: {:?}",
                result.configuration_changes
            );
            let mut attempt_counts = result
                .tasks
                .iter()
                .map(|task| task.attempts.len())
                .collect::<Vec<_>>();
            attempt_counts.sort_unstable();
            assert_eq!(attempt_counts, vec![1, 2], "Lead must request and verify one correction regardless of which parallel task finishes first");
            assert!(result.tasks.iter().all(|t| t.status == "completed"));
            let backend = result.tasks.iter().find(|t| t.id == "backend").unwrap();
            let frontend = result.tasks.iter().find(|t| t.id == "frontend").unwrap();
            assert!(backend.attempts[0].started_at < frontend.attempts[0].finished_at.unwrap());
            assert!(frontend.attempts[0].started_at < backend.attempts[0].finished_at.unwrap());
            assert_eq!(
                frontend.attempts.len(),
                1,
                "dependency coordination must resume the SAME attempt"
            );
            assert_eq!(result.coordination.len(), 1);
            assert_eq!(result.coordination[0].status, "resolved");
            assert!(
                result.coordination[0].sessions.len() >= 2,
                "Lead checks progress, waits, then checks the delivered contract"
            );
            if std::env::var("GUILLE_TEAM_TEST_NO_GIT").as_deref() == Ok("1") {
                assert_eq!(result.baseline[0]["mode"], "filesystem");
                assert!(!std::path::Path::new(&repo).join(".git").exists());
                let diff = std::fs::read_to_string(
                    std::path::Path::new(&result.evidence_dir).join("cambios/cambios.diff"),
                )
                .unwrap();
                assert!(diff.contains("backend.txt") && diff.contains("frontend.txt"));
            }
            for a in &result.artifacts {
                if a.status == "captured" {
                    assert!(std::path::Path::new(&result.evidence_dir)
                        .join(&a.relative_path)
                        .is_file());
                }
            }
            let before: serde_json::Value = serde_json::from_str(
                &std::fs::read_to_string(
                    std::path::Path::new(&result.evidence_dir).join("manifest.json"),
                )
                .unwrap(),
            )
            .unwrap();
            assert!(before["artifacts"].as_array().unwrap().len() > 5);
            assert!(result.notified);
            if !team.evidence_targets.is_empty() {
                assert!(
                    result
                        .observations
                        .iter()
                        .any(|o| o.phase == "before" && o.status == "captured"),
                    "real before screenshot missing: {:?}",
                    result.observations
                );
                let before = result
                    .observations
                    .iter()
                    .find(|o| o.phase == "before" && o.status == "captured")
                    .expect("real before screenshot");
                let after = result
                    .observations
                    .iter()
                    .find(|o| o.phase == "after" && o.status == "captured")
                    .expect("real after screenshot");
                let image = team_evidence_image(
                    handle.clone(),
                    result.id.clone(),
                    after.artifact_path.clone().unwrap(),
                )
                .unwrap();
                assert_eq!(image["sha256"], after.sha256.clone().unwrap());
                let path = std::path::Path::new(&result.evidence_dir)
                    .join(after.artifact_path.as_ref().unwrap());
                let bytes = std::fs::read(&path).unwrap();
                let mut changed = bytes.clone();
                changed.push(0);
                std::fs::write(&path, &changed).unwrap();
                assert!(team_evidence_image(
                    handle.clone(),
                    result.id.clone(),
                    after.artifact_path.clone().unwrap()
                )
                .is_err());
                std::fs::write(&path, bytes).unwrap();
                assert_ne!(before.sha256, after.sha256);
                assert!(before.details["text"].as_str().unwrap().contains("ausente"));
                assert!(after.details["text"]
                    .as_str()
                    .unwrap()
                    .contains("version 2"));
                if let Ok(out) = std::env::var("GUILLE_TEAM_TEST_ARTIFACTS") {
                    let out = std::path::Path::new(&out);
                    std::fs::create_dir_all(out).unwrap();
                    for (name, o) in [("before", before), ("after", after)] {
                        std::fs::copy(
                            std::path::Path::new(&result.evidence_dir)
                                .join(o.artifact_path.as_ref().unwrap()),
                            out.join(format!("{}.png", name)),
                        )
                        .unwrap();
                    }
                    std::fs::write(
                        out.join("observations.json"),
                        evidence::sanitize(
                            &serde_json::to_string_pretty(&result.observations).unwrap(),
                        ),
                    )
                    .unwrap();
                }
            }
            assert!(crate::approvals::auto_approve(
                &handle,
                result.tasks[0].attempts[0].session_id.as_ref().unwrap()
            ));
            assert!(crate::approvals::auto_approve(&handle, "normal-session"));
            assert_eq!(
                std::fs::read_to_string(std::path::Path::new(&repo).join("user.txt")).unwrap(),
                "user work\n"
            );
            assert!(read_db(&db(&handle).unwrap()).unwrap().chats[0].runs[0].notified);
            update(&handle, |store| {
                let saved = store.chats.iter_mut().find(|c| c.id == chat.id).unwrap();
                saved.messages.push(ChatMessage { continuous_fallback: None, clarification_start: None, id: "pending-status-test".into(), role: "assistant".into(), text: String::new(), created_at: now(), status: "pending".into(), run_id: Some(run_id.clone()), session_id: Some("lead-status-observation".into()), images: vec![] });
                Ok(())
            }).unwrap();
            let query = conversation::send(handle.clone(), chat.id.clone(), "¿Quién está bloqueado y qué falló?".into(), vec![]).unwrap();
            let saved = read(&handle).unwrap();
            let saved_chat = saved.chats.iter().find(|c| c.id == chat.id).unwrap();
            let reply = saved_chat.messages.iter().find(|m| m.id == query).unwrap();
            assert_eq!(reply.status, "complete", "status must be answered even with a pending Lead message");
            assert!(reply.session_id.is_none(), "a saved-status query must never call inference");
            assert_eq!(saved_chat.messages.iter().find(|m| m.id == "pending-status-test").unwrap().status, "pending");
            assert_eq!(saved_chat.runs.len(), 1);
            update(&handle, |store| { store.chats.iter_mut().find(|c| c.id == chat.id).unwrap().messages.iter_mut().find(|m| m.id == "pending-status-test").unwrap().status = "cancelled".into(); Ok(()) }).unwrap();
            let acceptance = conversation::send(handle.clone(), chat.id.clone(), "trabajo completado".into(), vec![]).unwrap();
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let saved = read(&handle).unwrap();
                let saved_chat = saved.chats.iter().find(|c| c.id == chat.id).unwrap();
                let reply = saved_chat.messages.iter().find(|m| m.id == acceptance).unwrap();
                if reply.status != "pending" {
                    assert_eq!(reply.status, "complete");
                    assert!(reply.text.contains("Registré tu visto bueno"));
                    assert!(reply.session_id.is_none(), "acceptance must not call inference or launch an agent");
                    assert_eq!(saved_chat.runs.len(), 1, "acceptance must not create another run");
                    break;
                }
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(20));
            }
            assert_eq!(run(&handle, &run_id).unwrap().status, "qa_approved");
            // Recovery blocks active attempts without sending another prompt.
            let mut durable = read(&handle).unwrap();
            durable.chats[0].runs[0].status = "running".into();
            recover(&mut durable);
            assert_eq!(durable.chats[0].runs[0].status, "blocked");
            assert_eq!(
                durable.chats[0].runs[0].tasks[0].attempts.len(),
                result.tasks[0].attempts.len()
            );
            let wait_for_run = |id: &str| -> Run {
                let deadline = Instant::now() + Duration::from_secs(180);
                loop {
                    let r = run(&handle, id).unwrap();
                    for p in pending_test_permissions(&handle) {
                        c.post(
                            &format!("/permission/{}/reply", p["id"].as_str().unwrap()),
                            serde_json::json!({"reply":"once"}),
                        )
                        .unwrap();
                    }
                    if !active(&r.status) {
                        return r;
                    }
                    assert!(Instant::now() < deadline, "run timed out: {:?}", r);
                    std::thread::sleep(Duration::from_millis(200));
                }
            };
            let wait_idle = |id: &str| {
                let deadline = Instant::now() + Duration::from_secs(30);
                loop {
                    let r = run(&handle, id).unwrap();
                    let statuses = c.get("/session/status").unwrap();
                    let sessions = r
                        .plan_session_id
                        .iter()
                        .cloned()
                        .chain(r.tasks.iter().flat_map(|task| task.attempts.iter().filter_map(|attempt| attempt.session_id.clone())))
                        .collect::<Vec<_>>();
                    let busy = sessions.iter().any(|session| {
                        statuses[session.as_str()]["type"]
                            .as_str()
                            .map(|status| status != "idle")
                            .unwrap_or(false)
                    });
                    if !busy {
                        return;
                    }
                    assert!(Instant::now() < deadline, "las sesiones del run siguen activas: {:?}", statuses);
                    std::thread::sleep(Duration::from_millis(200));
                }
            };
            let retry_idle = |id: &str| {
                let deadline = Instant::now() + Duration::from_secs(60);
                loop {
                    wait_idle(id);
                    match control(&handle, id, "retry") {
                        Ok(()) => return,
                        Err(error) if error.contains("sigue activa") && Instant::now() < deadline => {
                            std::thread::sleep(Duration::from_millis(200));
                        }
                        Err(error) => panic!("{error}"),
                    }
                }
            };
            // Model removal blocks, explicit reassignment resumes the same task.
            let mut missing = team.clone();
            missing.id = String::new();
            missing.members[1].model.model_id = "qa-missing".into();
            let missing = teams_save(handle.clone(), missing).unwrap();
            let chat = team_chats_create(handle.clone(), missing.id).unwrap();
            let missing_run =
                team_runs_start(handle.clone(), chat.id, "Comprobar modelo ausente".into())
                    .unwrap();
            let blocked = wait_for_run(&missing_run);
            assert_eq!(blocked.status, "blocked");
            assert!(!blocked.notified);
            assert!(blocked.tasks[0].attempts[0].session_id.is_none());
            team_runs_model(
                handle.clone(),
                missing_run.clone(),
                "backend".into(),
                team.members[1].model.clone(),
                None,
            )
            .unwrap();
            control(&handle, &missing_run, "retry").unwrap();
            let recovered = wait_for_run(&missing_run);
            assert_eq!(recovered.status, "completed", "{:?}", recovered);
            assert_eq!(recovered.tasks[0].attempts.len(), 2);
            assert_eq!(recovered.configuration_changes.len(), 1);
            // A corrupt reviewer never yields a successful delivery.
            let mut invalid = team.clone();
            invalid.id = String::new();
            invalid.members[0].model.model_id = "qa-invalid-review".into();
            let invalid = teams_save(handle.clone(), invalid).unwrap();
            let chat = team_chats_create(handle.clone(), invalid.id).unwrap();
            let invalid_run =
                team_runs_start(handle.clone(), chat.id, "Revisión inválida".into()).unwrap();
            let blocked = wait_for_run(&invalid_run);
            assert_eq!(blocked.status, "blocked");
            assert!(!blocked.notified);
            assert!(matches!(
                blocked.tasks[0].attempts[0].review.as_ref().unwrap().status,
                ReviewStatus::ReviewError
            ));
            control(&handle, &invalid_run, "cancel").unwrap();
            assert_eq!(run(&handle, &invalid_run).unwrap().status, "cancelled");
            // A real usage budget blocks before any worker; adjusting it is audited.
            let mut limited = team.clone();
            limited.id = String::new();
            limited.limits.max_tokens = Some(1);
            if let Some(target) = limited.evidence_targets.first_mut() {
                target.url = target.url.replace("/app", "/capture-recovery");
                target.wait_for_selector = Some("main".into());
            }
            let limited = teams_save(handle.clone(), limited).unwrap();
            let chat = team_chats_create(handle.clone(), limited.id).unwrap();
            let limited_run = team_runs_start(
                handle.clone(),
                chat.id,
                "Presupuesto y recuperación de evidencia obligatoria".into(),
            )
            .unwrap();
            let blocked = wait_for_run(&limited_run);
            assert_eq!(blocked.status, "blocked");
            assert!(!blocked.notified);
            assert!(blocked.tasks.is_empty());
            assert!(blocked.error.as_deref().unwrap().contains("presupuesto"));
            assert!(blocked
                .session_usage
                .values()
                .any(|v| v["tokens"].as_u64().unwrap_or(0) > 0));
            team_runs_limits(handle.clone(), limited_run.clone(), Limits::default()).unwrap();
            control(&handle, &limited_run, "retry").unwrap();
            let blocked = wait_for_run(&limited_run);
            assert_eq!(blocked.status, "blocked");
            assert!(
                blocked.tasks.iter().all(|t| t.attempts.is_empty()),
                "required before capture must block every worker"
            );
            std::fs::write(
                std::path::Path::new(&repo).join("capture-before-ready.flag"),
                "ready",
            )
            .unwrap();
            retry_idle(&limited_run);
            let blocked = wait_for_run(&limited_run);
            assert_eq!(blocked.status, "blocked");
            assert!(
                blocked.tasks.iter().all(|t| t.status == "completed"),
                "after capture failure must preserve completed workers"
            );
            assert!(!blocked.notified);
            assert!(blocked
                .error
                .as_deref()
                .unwrap()
                .contains("flujo obligatorio"));
            let attempts: Vec<_> = blocked.tasks.iter().map(|t| t.attempts.len()).collect();
            std::fs::write(
                std::path::Path::new(&repo).join("capture-ready.flag"),
                "ready",
            )
            .unwrap();
            retry_idle(&limited_run);
            let recovered = wait_for_run(&limited_run);
            assert_eq!(recovered.status, "completed");
            assert_eq!(
                recovered
                    .tasks
                    .iter()
                    .map(|t| t.attempts.len())
                    .collect::<Vec<_>>(),
                attempts
            );
            assert_eq!(recovered.configuration_changes.len(), 1);
            assert!(recovered
                .observations
                .iter()
                .any(|o| o.phase == "before" && o.status == "unavailable"));
            assert!(
                recovered
                    .observations
                    .iter()
                    .rev()
                    .find(|o| o.phase == "after")
                    .unwrap()
                    .status
                    == "captured"
            );
        }));
        let _ = tx.send(result);
    });
    let deadline = Instant::now() + Duration::from_secs(420);
    let result = loop {
        app.run_iteration(|_, _| {});
        if let Ok(result) = rx.try_recv() {
            break result;
        }
        assert!(Instant::now() < deadline, "Tauri test timed out");
        std::thread::sleep(Duration::from_millis(10));
    };
    drop(app);
    let _ = std::fs::remove_dir_all(data_dir);
    if let Err(error) = result {
        std::panic::resume_unwind(error);
    }
}

fn plan_v2_team_scenario(app: &AppHandle, repo: &str) {
    let invalid = std::env::var("GUILLE_TEAM_TEST_INVALID_PLAN_V2").as_deref() == Ok("1");
    let routed = std::env::var("GUILLE_TEAM_TEST_ROUTING").as_deref() == Ok("1");
    let mut team = domain::tests::team();
    team.project_root = repo.into(); team.allowed_repositories = vec![repo.into()];
    team.plan_v2.enabled = true; team.plan_v2.review_before_start = !invalid;
    team.members[0].model.model_id = "qa-lead".into();
    if routed {
        team.plan_v2.routing.enabled=true;
        for (category,model) in [("code","qa-backend"),("visual","qa-frontend"),("review","qa-lead")] {
            let candidate=|model:&str| routing::ModelCandidate{runtime_id:"opencode".into(),provider_id:"openai".into(),model_id:model.into(),capability_scope:"provider:openai".into(),variant:None};
            team.plan_v2.routing.routes.push(routing::CategoryRoute{category:category.into(),candidates:vec![candidate("not-available"),candidate(model)]});
        }
    }
    for role in ["backend","frontend"] {
        let mut member = team.members[0].clone(); member.id = role.into(); member.name = role.into();
        member.model.model_id = format!("qa-{role}"); member.tools = vec!["read".into(),"write".into(),"edit".into(),"bash".into()];
        team.members.push(member);
    }
    let team = teams_save(app.clone(),team).unwrap();
    let chat = team_chats_create(app.clone(),team.id).unwrap();
    let wait = |run_id: &str, status: &str| -> Run {
        let deadline = Instant::now() + Duration::from_secs(180);
        loop {
            let r = run(app,run_id).unwrap();
            if r.status == status { return r; }
            assert!(!["blocked","failed","planning_blocked"].contains(&r.status.as_str()),"Expected {status}, got {:?}",r);
            assert!(Instant::now() < deadline,"Plan V2 timed out: {:?}",r);
            let client = runner::test_client(app,repo).unwrap();
            for permission in pending_test_permissions(app) {
                client.post(&format!("/permission/{}/reply",permission["id"].as_str().unwrap()),serde_json::json!({"reply":"once"})).unwrap();
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    };
    let wait_settled = |run_id: &str| -> Run {
        let deadline = Instant::now() + Duration::from_secs(180);
        loop {
            let r = run(app,run_id).unwrap();
            if !conflicts::occupies(&r) { return r; }
            assert!(Instant::now() < deadline, "Run still owns the folder: {:?}", r.status);
            let client = runner::test_client(app,repo).unwrap();
            for permission in pending_test_permissions(app) {
                client.post(&format!("/permission/{}/reply",permission["id"].as_str().unwrap()),serde_json::json!({"reply":"once"})).unwrap();
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    };
    if invalid {
        for i in 0..20 {
            let id = team_runs_start(app.clone(),chat.id.clone(),format!("Invalid V2 fixture {i}")).unwrap();
            let blocked = wait(&id,"planning_blocked");
            assert!(blocked.tasks.is_empty());
            assert!(!blocked.plan_v2.validation.unwrap().valid);
            assert_eq!(blocked.plan_v2.rejected_proposals.len(),3);
            if let Some(session) = blocked.plan_session_id.as_deref() {
                wait_for_session_idle(app, session);
            }
            wait_settled(&id);
        }
        return;
    }
    let missing_id = team_runs_start(app.clone(),chat.id.clone(),"Requisito omitido de cobertura: validar refresh expirado".into()).unwrap();
    let missing = wait(&missing_id,"planning_blocked");
    assert!(missing.tasks.is_empty());
    assert_eq!(missing.plan_v2.revision_number,0);
    assert!(missing.plan_v2.validation.unwrap().issues.iter().any(|i| i.code == plan_v2::PlanErrorCode::MissingCoverage));
    wait_settled(&missing_id);
    let id = team_runs_start(app.clone(),chat.id.clone(),"Crear backend y frontend comprobables · Plan V2".into()).unwrap();
    let ready = wait(&id,"plan_ready");
    assert!(ready.tasks.iter().all(|t| t.attempts.is_empty()));
    assert_eq!(ready.plan_v2.revision_number,1);
    assert!(!ready.plan_v2.discovery.is_empty());
    let patch = plan_v2::PlanPatch { operation_id:domain::id(),run_id:id.clone(),expected_revision:1,expected_digest:ready.plan_v2.digest,
        reason:"Priorizar Frontend antes de despachar el plan".into(),operations:vec![plan_v2::PlanOperation::ReprioritizePending { task_id:"frontend".into(),priority:1 }] };
    let preview = preview_plan_patch(app.clone(),patch.clone()).unwrap();
    assert_eq!(preview.number,2);
    assert_eq!(run(app,&id).unwrap().plan_v2.revision_number,1);
    let remote_receipt = crate::remote::test_teams_board(app,&chat.id,patch.clone());
    let receipt = apply_plan_patch(app.clone(),patch.clone()).unwrap();
    assert_eq!(remote_receipt["id"],receipt.id);
    assert_eq!(apply_plan_patch(app.clone(),patch).unwrap().id,receipt.id);
    update_run(app,&id,|r| { r.guidance.push("Priorizar Backend antes del despacho".into()); r.plan_v2.pending_change = true; Ok(()) }).unwrap();
    assert!(!plan_v2::apply_guidance(app,&id).unwrap().is_empty());
    assert_eq!(run(app,&id).unwrap().plan_v2.revision_number,3);
    assert!(!run(app,&id).unwrap().plan_v2.pending_change);
    control(app,&id,"start_plan").unwrap();
    let finished = wait(&id,"completed");
    assert_eq!(finished.plan_v2.revision_number,3);
    assert!(finished.tasks.iter().all(|t| t.status == "completed" && !t.attempts.is_empty()));
    assert!(finished.tasks.iter().all(|t| plan_v2::verification_passed(t,&t.attempts.last().unwrap().commands,&t.attempts.last().unwrap().observations)));
    assert_ne!(finished.status,"qa_approved");
    if routed {
        for task in &finished.tasks {
            let attempt=task.attempts.last().unwrap();let receipt=attempt.routing.as_ref().expect("durable routing receipt");
            assert_eq!(receipt.selected.model_id,format!("qa-{}",task.id));assert_eq!(receipt.considered[0].reason,"not_connected_or_unavailable");
            assert_eq!(receipt.selected.model_id,attempt.agent.model.model_id);
        }
        assert!(finished.support_reports.iter().all(|r| r.routing.is_some()));
    }
    let reloaded = read_db(&db(app).unwrap()).unwrap();
    let durable = reloaded.chats.iter().flat_map(|c| &c.runs).find(|r| r.id == id).unwrap();
    assert_eq!(durable.plan_v2.revisions[1].id,receipt.id);
    assert_eq!(durable.plan_v2.digest,plan_v2::plan_digest(durable));
}

fn circular_team_scenario(handle: &tauri::AppHandle, repo: &str) {
    let lead_help = std::env::var("GUILLE_TEAM_TEST_HELP").as_deref() == Ok("1");
    let slot_wait = std::env::var("GUILLE_TEAM_TEST_SLOT").as_deref() == Ok("1");
    let mut team = super::domain::tests::team();
    team.project_root = repo.into();
    team.allowed_repositories = vec![repo.into()];
    team.max_parallel_tasks = 2;
    if lead_help { team.max_retries_per_task = 0; }
    team.members[0].model.model_id = "qa-lead".into();
    for role in ["backend", "frontend"] {
        let mut worker = team.members[0].clone();
        worker.id = role.into(); worker.name = role.into(); worker.role = role.into();
        worker.model.model_id = format!("qa-{}", role);
        worker.tools = ["read", "write", "edit", "bash"].iter().map(|s| s.to_string()).collect();
        team.members.push(worker);
    }
    if slot_wait { team.members.iter_mut().for_each(|m| m.max_concurrent_tasks = 1); }
    let team = teams_save(handle.clone(), team).unwrap();
    let chat = team_chats_create(handle.clone(), team.id).unwrap();
    let id = team_runs_start(handle.clone(), chat.id.clone(), "Separar dependencias circulares sin perder sesiones ni criterios".into()).unwrap();
    let client = runner::test_client(handle, repo).unwrap();
    let deadline = Instant::now() + Duration::from_secs(150);
    let result = loop {
        for permission in pending_test_permissions(handle) {
            client.post(&format!("/permission/{}/reply", permission["id"].as_str().unwrap()), serde_json::json!({"reply":"once"})).unwrap();
        }
        let r = run(handle, &id).unwrap();
        if !active(&r.status) { break r; }
        assert!(Instant::now() < deadline, "circular team timed out: {:?}", r);
        std::thread::sleep(Duration::from_millis(100));
    };
    assert_eq!(result.status, "completed", "{:?}", result);
    assert!(result.tasks.iter().all(|t| t.status == "completed" && t.attempts.last().unwrap().commands.len() == 1));
    if lead_help {
        let backend = result.tasks.iter().find(|t| t.id == "backend").unwrap();
        let frontend = result.tasks.iter().find(|t| t.id == "frontend").unwrap();
        assert_eq!(backend.attempts.len(), 3);
        assert_eq!(frontend.attempts.len(), 1);
        let sessions: std::collections::HashSet<_> = backend.attempts.iter().map(|a| a.session_id.as_ref().unwrap()).collect();
        assert_eq!(sessions.len(), 1, "Lead assistance must continue the same worker session");
        assert!(matches!(backend.attempts[1].review.as_ref().unwrap().status, ReviewStatus::ChangesRequested));
        assert!(!backend.attempts[1].review.as_ref().unwrap().criteria_satisfied);
        assert!(frontend.attempts[0].finished_at.unwrap() <= backend.attempts[2].started_at, "Independent Frontend must finish while Backend is being repaired");
        assert!(result.coordination.iter().all(|c| c.kind == "technical_blocker"));
        assert!(result.support_reports.iter().any(|r|r.kind=="investigation" && r.status=="completed" && r.agent.role=="Solucionador"));
        assert!(result.support_reports.iter().any(|r|r.kind=="task_review" && r.agent.role=="Supervisor"));
        assert!(result.configuration_changes.iter().any(|c| c["kind"] == "automaticCloseoutRepair"), "A technical closeout cannot be delegated to the user");
        assert!(result.configuration_changes.iter().any(|c| c["kind"] == "automaticCoordinatorRecovery"), "The Lead must recover its own exhausted corrections without blocking the team");
    } else { assert!(result.tasks.iter().all(|t| t.attempts.len() == 1)); }
    assert_eq!(result.coordination.len(), if slot_wait { 1 } else { 2 });
    assert!(result.coordination.iter().all(|c| c.status == "resolved"));
    if slot_wait {
        assert_eq!(result.tasks.len(), 2, "No replacement tasks should be created to free a slot");
        assert!(result.tasks.iter().all(|t| t.assigned_agent_id == "frontend"));
        assert!(!result.configuration_changes.iter().any(|c| c["kind"] == "automaticDeadlockRecovery"));
    } else {
        assert!(result.coordination.iter().flat_map(|c| &c.replies).any(|reply| reply["status"] == "repair_requested"));
        if !lead_help { assert!(result.configuration_changes.iter().any(|c| c["resumedTaskIds"].as_array().is_some_and(|ids| !ids.is_empty()))); }
    }
    assert!(super::coordination::circular_tasks(&result).is_empty());
    for role in ["backend", "frontend"] {
        assert_eq!(std::fs::read_to_string(std::path::Path::new(repo).join(format!("{}.txt", role))).unwrap(), "version 2\n");
    }
    assert_eq!(std::fs::read_to_string(std::path::Path::new(repo).join("user.txt")).unwrap(), "user work\n");
    if std::env::var("GUILLE_TEAM_TEST_NO_GIT").as_deref() == Ok("1") {
        assert!(!std::path::Path::new(repo).join(".git").exists());
    }
    for task in &result.tasks {
        let session = task.attempts[0].session_id.as_ref().unwrap();
        let history = client.get(&format!("/session/{}/message", session)).unwrap();
        let writes = history.as_array().unwrap().iter().flat_map(|m| m["parts"].as_array().into_iter().flatten()).filter(|p| p["tool"] == "write" && p["state"]["status"] == "completed").count();
        assert_eq!(writes, 1, "Continuing the same session must not repeat its file write");
        assert_eq!(history.as_array().unwrap().iter().flat_map(|m| m["parts"].as_array().into_iter().flatten()).filter(|p| p["tool"] == "bash" && p["state"]["status"] == "completed").count(), 1, "Lead guidance must not replay a completed command");
        assert_eq!(task.acceptance_criteria.len(), 2);
    }
    let persisted = read_db(&db(handle).unwrap()).unwrap();
    assert_eq!(persisted.chats[0].runs[0].coordination.len(), if slot_wait { 1 } else { 2 });
    assert!(persisted.chats[0].runs[0].coordination.iter().all(|c| c.status == "resolved"));
}

fn automatic_team_scenario(handle: &tauri::AppHandle, repo: &str) {
    let chat = team_chats_auto(handle.clone(), repo.into(), ModelRef { provider_id: "openai".into(), model_id: "qa-lead".into() }, None).unwrap();
    assert!(read(handle).unwrap().teams.is_empty());
    assert!(chat.team.autonomous);
    assert_eq!(chat.team.members.len(), 1);
    let wait_reply = |reply_id: &str| {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let store = read(handle).unwrap();
            let message = store.chats.iter().find(|c| c.id == chat.id).unwrap().messages.iter().find(|m| m.id == reply_id).unwrap().clone();
            if message.status != "pending" { assert_eq!(message.status, "complete", "{:?}", message); break message; }
            if Instant::now() >= deadline {
                let c = runner::test_client(handle, repo).unwrap();
                let history = message.session_id.as_ref().map(|session| c.get(&format!("/session/{}/message",session)));
                panic!("chat response timed out: {:?}; statuses: {:?}; permissions: {:?}; history: {:?}", message, c.get("/session/status"), pending_test_permissions(handle), history);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    };
    let question = team_chat_send(handle.clone(), chat.id.clone(), "Explicame cómo organizás el equipo".into(), Some(vec![ImageInput { filename: "referencia.png".into(), mime: "image/png".into(), url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==".into() }])).unwrap();
    let reply = wait_reply(&question);
    assert!(reply.text.contains("especialistas"));
    assert!(start_run(handle.clone(), chat.id.clone(), "Pedido ya finalizado".into(), vec![], Some(&question)).is_err(), "a completed/cancelled conversation turn cannot launch late work");
    assert!(read(handle).unwrap().chats[0].runs.is_empty(), "an explanation must not launch work");
    assert!(is_team_session(handle, reply.session_id.as_deref().unwrap()));
    let observation = team_chat_send(handle.clone(), chat.id.clone(), "Consultá las herramientas de la PC del equipo".into(), None).unwrap();
    let observed = wait_reply(&observation);
    assert!(observed.text.contains("observado"));
    assert!(read(handle).unwrap().chats[0].runs.is_empty(), "PC observation must not start file-editing work");
    let history = runner::test_client(handle, repo).unwrap().get(&format!("/session/{}/message", observed.session_id.unwrap())).unwrap();
    assert!(history.as_array().unwrap().iter().flat_map(|m| m["parts"].as_array().into_iter().flatten()).any(|p| p["tool"] == "desktop_status" && p["state"]["status"] == "completed"));
    let request = team_chat_send(handle.clone(), chat.id.clone(), "Crear dos servicios Backend y una pantalla Frontend, repartidos por el Lead".into(), None).unwrap();
    let acknowledgment = wait_reply(&request);
    assert!(acknowledgment.clarification_start.is_none());
    assert!(!acknowledgment.text.contains("¿Qué saludo"));
    let saved = read_db(&db(handle).unwrap()).unwrap();
    assert_eq!(saved.chats[0].runs.len(), 1);
    assert!(saved.chats[0].runs[0].goal.contains("¿Qué saludo"));
    let id = read(handle).unwrap().chats[0].runs[0].id.clone();
    let status_reply = team_chat_send(handle.clone(), chat.id.clone(), "¿Cómo va el estado?".into(), None).unwrap();
    let message = wait_reply(&status_reply);
    assert!(message.session_id.is_none(), "saved status must not call inference");
    let client = runner::test_client(handle, repo).unwrap();
    let deadline = Instant::now() + Duration::from_secs(150);
    let result = loop {
        for permission in pending_test_permissions(handle) {
            assert_ne!(permission["permission"],"edit","Owned source files must not ask the user for editing permission");
            assert_ne!(permission["permission"],"external_directory","Assigned project files must remain in scope");
            client.post(&format!("/permission/{}/reply", permission["id"].as_str().unwrap()), serde_json::json!({"reply":"once"})).unwrap();
        }
        let r = run(handle, &id).unwrap();
        if !active(&r.status) { break r; }
        assert!(Instant::now() < deadline, "automatic team timed out: {:?}", r);
        std::thread::sleep(Duration::from_millis(100));
    };
    assert_eq!(result.status, "completed", "{:?}", result);
    assert_eq!(result.team.members.len(), 5);
    assert!(result.team.members.iter().any(|m|m.role=="Supervisor"));
    assert_eq!(result.team.members.iter().filter(|m| m.role == "Backend").count(), 2);
    let supervision=std::env::var("GUILLE_TEAM_TEST_SUPERVISION").as_deref()==Ok("1");
    assert_eq!(result.tasks.len(), if supervision {4} else {3});
    if supervision {
        let reports:Vec<_>=result.support_reports.iter().filter(|s|s.kind=="goal_analysis").collect();
        assert_eq!(reports.len(),2);assert_eq!(reports[0].result["criteriaSatisfied"],false);assert_eq!(reports[1].result["criteriaSatisfied"],true);
        assert!(result.tasks.iter().any(|t|t.id=="integration" && t.status=="completed"));
    }
    assert!(result.tasks.iter().all(|t| t.status == "completed" && t.attempts.len() == 1));
    let attempts: Vec<_> = result.tasks.iter().filter(|t|t.id!="integration").map(|t| &t.attempts[0]).collect();
    assert!(attempts.iter().map(|a| a.started_at).max().unwrap() < attempts.iter().map(|a| a.finished_at.unwrap()).min().unwrap());
    assert!(attempts.iter().all(|a| !a.commands.is_empty()));
    assert_eq!(result.chat_summary.as_ref().unwrap().tested, "Las tres comprobaciones pasaron.");
    let persisted = read_db(&db(handle).unwrap()).unwrap();
    assert_eq!(persisted.chats[0].team.members.len(), 1, "chat seed stays automatic");
    assert_eq!(persisted.chats[0].runs[0].team.members.len(), 5);
    assert_eq!(persisted.chats[0].runs[0].chat_summary.as_ref().unwrap().done, "Creé dos servicios y la pantalla.");
    for report in &result.support_reports {
        assert!(is_team_session(handle,&report.session_id), "Support sessions must remain owned by this team");
        let history=client.get_resilient(&format!("/session/{}/message",report.session_id)).unwrap();
        assert!(!history.as_array().unwrap().iter().flat_map(|m|m["parts"].as_array().into_iter().flatten()).any(|p|["write","edit","apply_patch","bash","desktop_execute","browser_navigate_page"].contains(&p["tool"].as_str().unwrap_or(""))), "Support agents must not write or bypass worker permissions");
    }
    assert!(persisted.teams.is_empty());
    assert_eq!(persisted.chats[0].messages[0].images.len(), 1);
    assert_eq!(persisted.chats[0].runs[0].images.len(), 1);
    assert_eq!(persisted.chats[0].messages[0].images[0].id, persisted.chats[0].runs[0].images[0].id);
    assert!(team_image_read(handle.clone(), persisted.chats[0].runs[0].images[0].id.clone()).unwrap().starts_with("data:image/png;base64,"));
    assert!(team_image_read(handle.clone(), "../auth.json".into()).is_err());
    let image_path = crate::app_data_file(handle, "team-images").unwrap().join(&persisted.chats[0].runs[0].images[0].id);
    let original_image = std::fs::read(&image_path).unwrap();
    std::fs::write(&image_path, b"changed image").unwrap();
    assert!(team_image_read(handle.clone(), persisted.chats[0].runs[0].images[0].id.clone()).is_err());
    std::fs::write(&image_path, original_image).unwrap();
    assert!(result.configuration_changes.iter().any(|c| c["kind"]=="automaticPlanFormatRepair"), "Wrapped provider plan must be repaired before dispatching workers");
    assert_eq!(persisted.chats[0].runs.len(), 1, "conversation must not duplicate runs");
    assert_eq!(persisted.chats[0].messages.len(), 8);
    let mut interrupted = persisted.clone();
    let last = interrupted.chats[0].messages.len() - 1;
    interrupted.chats[0].messages[last].status = "pending".into();
    recover(&mut interrupted);
    assert_eq!(interrupted.chats[0].messages[last].status, "interrupted");
    assert!(interrupted.chats[0].messages[last].text.contains("no se repitió"));
    assert_eq!(interrupted.chats[0].runs.len(), 1);
    // A terminal run with an orphaned recorded session still owns the folder.
    // The bulk-stop action must settle it using the real engine, preserving
    // the completed delivery and its observed verification commands.
    update_run(handle,&result.id,|run| {
        run.tasks[0].attempts.last_mut().unwrap().finished_at=None;
        Ok(())
    }).unwrap();
    assert!(conflicts::occupies(&run(handle,&result.id).unwrap()));
    let stopped=conflicts::stop(handle,&chat.id,vec![result.id.clone()]).unwrap();
    assert!(serde_json::to_value(stopped).unwrap()[0]["stopped"].as_bool().unwrap());
    let settled=run(handle,&result.id).unwrap();
    assert!(!conflicts::occupies(&settled));
    assert_eq!(settled.status,"completed");
    assert_eq!(settled.artifacts.len(),result.artifacts.len());
    assert_eq!(settled.tasks[0].attempts[0].commands,result.tasks[0].attempts[0].commands);
    if std::env::var("GUILLE_TEAM_TEST_TRANSPORT").as_deref() == Ok("1") {
        // A real blocked task must not prevent a later independent task from
        // getting a worker when there is only one execution slot.
        let mut followup = result.clone();
        followup.id = super::domain::id();
        followup.status = "running".into();
        followup.finished_at = None;
        followup.notified = false;
        followup.team.max_parallel_tasks = 1;
        followup.evidence_dir = format!("{}-independent", result.evidence_dir);
        followup.baseline = evidence::baseline(&followup.team.allowed_repositories, std::path::Path::new(&followup.evidence_dir)).unwrap();
        followup.artifacts.clear();
        followup.observations.clear();
        evidence::initial(&mut followup).unwrap();
        followup.tasks[0].status = "blocked".into();
        followup.tasks[0].error = Some("La cuenta de este integrante necesita atención".into());
        followup.tasks[2].status = "pending".into();
        followup.tasks[2].attempts.clear();
        let retained_attempt = followup.tasks[1].attempts[0].id.clone();
        let followup_id = followup.id.clone();
        update(handle, |store| { store.chats[0].runs.push(followup); Ok(()) }).unwrap();
        runner::launch(handle, &followup_id);
        let deadline = Instant::now() + Duration::from_secs(60);
        let final_run = loop {
            for permission in pending_test_permissions(handle) {
                client.post(&format!("/permission/{}/reply", permission["id"].as_str().unwrap()), serde_json::json!({"reply":"once"})).unwrap();
            }
            let current = run(handle, &followup_id).unwrap();
            if !active(&current.status) { break current; }
            assert!(Instant::now() < deadline, "independent task did not advance: {:?}", current);
            std::thread::sleep(Duration::from_millis(100));
        };
        assert_eq!(final_run.status, "blocked");
        assert_eq!(final_run.tasks[2].status, "completed", "independent work must finish before requiring intervention: {:?}", final_run.tasks[2]);
        assert_eq!(final_run.tasks[1].attempts.len(), 1);
        assert_eq!(final_run.tasks[1].attempts[0].id, retained_attempt, "completed work must not be replayed");
        let failed_id = team_chat_send(handle.clone(), chat.id.clone(), "Forzar rechazo Zen".into(), None).unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let store = read(handle).unwrap();
            let failed = store.chats[0].messages.iter().find(|m| m.id == failed_id).unwrap();
            if failed.status != "pending" {
                assert_eq!(failed.status, "error");
                assert!(failed.text.contains("restringido a la aplicación OpenCode"), "{}", failed.text);
                break;
            }
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(100));
        }
        let question = team_chat_send(handle.clone(), chat.id.clone(), "¿Qué falló?".into(), None).unwrap();
        let explanation = wait_reply(&question);
        assert!(explanation.session_id.is_none(), "explaining saved failure must not use inference");
        assert!(explanation.text.contains("restringido a la aplicación OpenCode"));
        team_chats_model(handle.clone(), chat.id.clone(), chat.team.lead_agent_id.clone(), ModelRef { provider_id:"openai".into(), model_id:"qa-lead".into() }, None).unwrap();
        assert_eq!(run(handle, &followup_id).unwrap().tasks[1].attempts[0].id, retained_attempt);
    }
}
