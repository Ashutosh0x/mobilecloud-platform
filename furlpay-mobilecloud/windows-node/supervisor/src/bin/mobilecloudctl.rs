//! `mobilecloudctl` — operator command line for the MobileCloud Windows node.

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    std::process::exit(mobilecloud_supervisor::ctl::run(&args));
}
