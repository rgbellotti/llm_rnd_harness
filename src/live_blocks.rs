//! Process-local range store for the text a model is streaming right now.
//!
//! The browser must not have to keep a whole thinking/response block just
//! because the model is still producing it. The server already receives each
//! delta, so it keeps the authoritative live text here and answers bounded
//! range reads. Completed, recorded blocks move back to history; unrecorded
//! blocks stay here for the life of the harness process.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct Key {
    run_id: String,
    round: usize,
    kind: &'static str,
}

#[derive(Clone, Debug)]
struct Block {
    text: String,
    complete: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct BlockSlice {
    pub(crate) text: String,
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) total: usize,
    pub(crate) complete: bool,
}

#[derive(Clone, Default)]
pub(crate) struct LiveBlocks {
    inner: Arc<Mutex<HashMap<Key, Block>>>,
}

impl LiveBlocks {
    fn lock(&self) -> MutexGuard<'_, HashMap<Key, Block>> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn append(&self, run_id: &str, round: usize, kind: &'static str, text: &str) {
        if text.is_empty() {
            return;
        }
        let key = Key { run_id: run_id.to_string(), round, kind };
        let mut blocks = self.lock();
        let block = blocks.entry(key).or_insert_with(|| Block { text: String::new(), complete: false });
        if block.complete {
            return;
        }
        block.text.push_str(text);
    }

    /// Mark a block finished. A durable history row replaces the live copy;
    /// an unrecorded block stays available for this process lifetime.
    pub(crate) fn finish(&self, run_id: &str, round: usize, kind: &'static str, durable: bool) {
        let key = Key { run_id: run_id.to_string(), round, kind };
        let mut blocks = self.lock();
        if durable {
            blocks.remove(&key);
        } else if let Some(block) = blocks.get_mut(&key) {
            block.complete = true;
        }
    }

    pub(crate) fn range(
        &self,
        run_id: &str,
        round: usize,
        kind: &'static str,
        offset: Option<usize>,
        limit: usize,
        tail: bool,
        before: Option<usize>,
    ) -> Option<BlockSlice> {
        let key = Key { run_id: run_id.to_string(), round, kind };
        let blocks = self.lock();
        let block = blocks.get(&key)?;
        Some(slice_block(&block.text, block.complete, offset, limit, tail, before))
    }

    }

fn floor_boundary(text: &str, mut at: usize) -> usize {
    at = at.min(text.len());
    while at > 0 && !text.is_char_boundary(at) {
        at -= 1;
    }
    at
}

fn ceil_boundary(text: &str, mut at: usize) -> usize {
    at = at.min(text.len());
    while at < text.len() && !text.is_char_boundary(at) {
        at += 1;
    }
    at
}

pub(crate) fn slice_block(
    text: &str,
    complete: bool,
    offset: Option<usize>,
    limit: usize,
    tail: bool,
    before: Option<usize>,
) -> BlockSlice {
    let total = text.len();
    if let Some(before) = before {
        let end = ceil_boundary(text, before.min(total));
        let start = floor_boundary(text, end.saturating_sub(limit));
        return BlockSlice {
            text: text[start..end].to_string(),
            start,
            end,
            total,
            complete,
        };
    }
    let start = if tail {
        floor_boundary(text, total.saturating_sub(limit))
    } else {
        floor_boundary(text, offset.unwrap_or(0).min(total))
    };
    let end = if tail {
        total
    } else {
        ceil_boundary(text, start.saturating_add(limit).min(total))
    };
    BlockSlice {
        text: text[start..end].to_string(),
        start,
        end,
        total,
        complete,
    }
}

pub(crate) static LIVE_BLOCKS: std::sync::LazyLock<LiveBlocks> = std::sync::LazyLock::new(LiveBlocks::default);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_are_bounded_and_utf8_safe() {
        let text = "a😀b";
        let slice = slice_block(text, true, Some(1), 2, false, None);
        // Byte 1 starts the emoji, and byte 3 is inside it. The range grows
        // to include the whole code point rather than splitting UTF-8.
        assert_eq!(slice.text, "😀");
        assert_eq!(slice.start, 1);
        assert_eq!(slice.end, 5);
        assert_eq!(slice.total, 6);

        let tail = slice_block(text, true, None, 1, true, None);
        assert_eq!(tail.text, "b");
        assert_eq!(tail.start, 5);
        assert_eq!(tail.end, 6);
        // A tail that would cut the emoji grows to keep it whole.
        let wide_tail = slice_block(text, true, None, 2, true, None);
        assert_eq!(wide_tail.text, "😀b");
        assert_eq!(wide_tail.start, 1);
        assert_eq!(wide_tail.end, 6);

        let empty = slice_block(text, true, Some(99), 10, false, None);
        assert_eq!(empty.text, "");
        assert_eq!(empty.start, 6);
        assert_eq!(empty.end, 6);
    }

    #[test]
    fn durable_blocks_leave_the_live_store() {
        LIVE_BLOCKS.append("run-a", 1, "thinking", "hello");
        LIVE_BLOCKS.finish("run-a", 1, "thinking", false);
        let held = LIVE_BLOCKS.range("run-a", 1, "thinking", None, 100, true, None).unwrap();
        assert_eq!(held.text, "hello");
        assert_eq!(held.complete, true);

        LIVE_BLOCKS.append("run-b", 1, "thinking", "saved");
        LIVE_BLOCKS.finish("run-b", 1, "thinking", true);
        assert!(LIVE_BLOCKS.range("run-b", 1, "thinking", None, 100, true, None).is_none());
    }
}