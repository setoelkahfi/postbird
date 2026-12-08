//! Postbird's PostgreSQL agent as a library, so another app can run it in-process.
//!
//! Postbird itself launches the `postbird-agent` binary over stdio, and its tools arrive
//! through the host's MCP server. An embedding app (one that cannot spawn processes, such
//! as a Mac App Store or iOS build) uses [`PostbirdAgent::embedded`] and supplies the same
//! four tools as an in-process [`ed_acp::Toolset`], described by [`tool_definitions`].

mod profile;

pub use profile::{INFO, MAX_ROWS, PostbirdAgent, TOOL_NAMES, tool_definitions};
