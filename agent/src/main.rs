//! Postbird's ACP agent. The Electrobun host launches it and talks ACP over stdio.

use std::sync::Arc;

use ed_acp::{ServeOptions, cli, serve_stdio};
use postbird_agent::{INFO, PostbirdAgent};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    if std::env::args().any(|arg| arg == "--setup") {
        return cli::setup(&INFO).await;
    }
    // stderr only: stdout carries JSON-RPC.
    cli::init_logging();
    let opts = ServeOptions {
        yolo: false,
        surface: "app",
    };
    serve_stdio(Arc::new(PostbirdAgent::new()), opts).await?;
    Ok(())
}
