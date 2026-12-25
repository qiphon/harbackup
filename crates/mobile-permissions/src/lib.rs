use tauri::{
    Manager, Runtime,
    plugin::{Builder, PluginHandle, TauriPlugin},
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_autobackup_permissions);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("autobackup-permissions")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            let handle = api.register_android_plugin(
                "com.qiphon.autobackup.permissions",
                "PermissionsPlugin",
            )?;
            #[cfg(target_os = "ios")]
            let handle = api.register_ios_plugin(init_plugin_autobackup_permissions)?;
            app.manage(handle);
            Ok(())
        })
        .build()
}

pub fn handle<R: Runtime>(app: &tauri::AppHandle<R>) -> tauri::State<'_, PluginHandle<R>> {
    app.state()
}
