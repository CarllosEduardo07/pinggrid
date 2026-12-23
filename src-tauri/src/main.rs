#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Some(code) = pinggrid_lib::run_detour() {
        std::process::exit(code);
    }
    pinggrid_lib::run()
}
