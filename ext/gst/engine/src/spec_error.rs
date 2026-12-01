//! A spec error that no retry can fix.

use std::fmt;

/// A KV spec that is invalid as written: bad JSON, an invalid id, an unparseable pipeline. Retrying the same
/// value cannot help, so the engine reports it once and waits for the owner to write a new spec.
#[derive(Debug)]
pub struct SpecError(pub String);

impl fmt::Display for SpecError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for SpecError {}
