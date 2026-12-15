// The desktop shell is a window around the web client. It starts the daemon,
// which is shipped next to this executable, and stops it when the app exits.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

use tauri::{Manager, RunEvent};

struct Daemon(Mutex<Option<Child>>);

fn main() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let name = format!("endjoy-daemon{}", std::env::consts::EXE_SUFFIX);
            let path = std::env::current_exe()?.with_file_name(name);
            // If a daemon already runs (for example `bun run daemon`), this one
            // fails to take the port and exits; the client uses the running one.
            // The daemon watches the stdin pipe: it closes when this process
            // ends for any reason, including a crash, and the daemon then exits.
            let mut command = Command::new(path);
            command
                .env("ENDJOY_EXIT_WITH_PARENT", "1")
                .stdin(Stdio::piped());
            // Installers put the web client among the app's resources, which on
            // macOS and Linux is not the daemon's folder. The daemon checks the
            // folder and falls back to its own lookup when it holds no client.
            if let Ok(resources) = app.path().resource_dir() {
                command.env("ENDJOY_CLIENT_DIR", resources.join("client"));
            }
            // The daemon is a console program; without this flag Windows opens
            // a console window for it beside the app.
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                command.creation_flags(CREATE_NO_WINDOW);
            }
            let child = command.spawn().ok();
            app.manage(Daemon(Mutex::new(child)));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to start the endjoy window");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            if let Some(mut child) = handle.state::<Daemon>().0.lock().unwrap().take() {
                let _ = child.kill();
            }
        }
    });
}
