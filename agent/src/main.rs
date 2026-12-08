//! Postbird's ACP agent. The Electrobun host launches it and talks ACP over stdio.

mod profile;

use std::sync::Arc;

use ed_acp::{ServeOptions, cli, serve_stdio};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    if std::env::args().any(|arg| arg == "--setup") {
        return cli::setup(&profile::INFO).await;
    }
    // stderr only: stdout carries JSON-RPC.
    cli::init_logging();
    let opts = ServeOptions {
        yolo: false,
        surface: "app",
    };
    serve_stdio(Arc::new(profile::PostbirdAgent), opts).await?;
    Ok(())
}
