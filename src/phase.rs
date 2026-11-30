//! Per-run phase gate for end-wait and skip-thinking.
//!
//! A live run is either thinking (the provider stream) or waiting on one
//! tool execution. The page can end that phase without aborting the run.
//! The loop parks until the person sends a note, then continues with that
//! note. Stop still drops the task.
//!
//! Slots live in a process map keyed by run id. A run id is unique for
//! this process, and the registration removes its entry on drop, including
//! when Stop aborts the task. The map is not on [`crate::state::AppState`]
//! so every test literal does not have to grow a field that only the live
//! loop uses.

use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex, OnceLock},
    task::{Context, Poll},
};

use tokio::sync::{mpsc, oneshot};

/// What the loop is doing. Idle means a skip is refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PhaseKind {
    Idle,
    Think,
    Tool,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct PhaseSnapshot {
    pub kind: PhaseKind,
    pub generation: u64,
}

/// One message from POST /phase-skip to the run loop.
pub(crate) enum PhaseMsg {
    /// End the current phase. `ack` is true only when generation and kind
    /// still match, so a late click does not cancel the next phase.
    Begin {
        generation: u64,
        kind: PhaseKind,
        ack: oneshot::Sender<bool>,
    },
    /// The note for the model, after Begin was accepted.
    Reason {
        generation: u64,
        text: String,
        ack: oneshot::Sender<bool>,
    },
}

pub(crate) struct PhaseSlot {
    pub tx: mpsc::Sender<PhaseMsg>,
    pub published: Arc<Mutex<PhaseSnapshot>>,
}

fn slots() -> &'static Mutex<HashMap<String, PhaseSlot>> {
    static SLOTS: OnceLock<Mutex<HashMap<String, PhaseSlot>>> = OnceLock::new();
    SLOTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_slots() -> std::sync::MutexGuard<'static, HashMap<String, PhaseSlot>> {
    slots().lock().unwrap_or_else(|err| err.into_inner())
}

pub(crate) fn slot_for(run_id: &str) -> Option<PhaseSlot> {
    let map = lock_slots();
    let slot = map.get(run_id)?;
    Some(PhaseSlot {
        tx: slot.tx.clone(),
        published: Arc::clone(&slot.published),
    })
}

/// Removes this run's slot when the loop task ends or is aborted.
pub(crate) struct PhaseRegistration {
    run_id: String,
}

impl Drop for PhaseRegistration {
    fn drop(&mut self) {
        lock_slots().remove(&self.run_id);
    }
}

/// Held by the tool loop. `enter` publishes the phase the page may end.
pub(crate) struct PhaseGate {
    rx: mpsc::Receiver<PhaseMsg>,
    published: Arc<Mutex<PhaseSnapshot>>,
    generation: u64,
    kind: PhaseKind,
    _reg: PhaseRegistration,
}

impl PhaseGate {
    pub(crate) fn register(run_id: &str) -> Self {
        let (tx, rx) = mpsc::channel(8);
        let published = Arc::new(Mutex::new(PhaseSnapshot {
            kind: PhaseKind::Idle,
            generation: 0,
        }));
        lock_slots().insert(
            run_id.to_string(),
            PhaseSlot {
                tx,
                published: Arc::clone(&published),
            },
        );
        Self {
            rx,
            published,
            generation: 0,
            kind: PhaseKind::Idle,
            _reg: PhaseRegistration {
                run_id: run_id.to_string(),
            },
        }
    }

    pub(crate) fn enter(&mut self, kind: PhaseKind) {
        let mut guard = self
            .published
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let generation = guard.generation.wrapping_add(1);
        guard.generation = generation;
        guard.kind = kind;
        self.generation = generation;
        self.kind = kind;
    }

    pub(crate) fn leave(&mut self) {
        let mut guard = self
            .published
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let generation = guard.generation.wrapping_add(1);
        guard.generation = generation;
        guard.kind = PhaseKind::Idle;
        self.generation = generation;
        self.kind = PhaseKind::Idle;
    }

    /// Completes when a Begin matches this phase. A mismatch is acked
    /// false and ignored. `false` means the channel closed.
    pub(crate) fn poll_begin(&mut self) -> PollBegin<'_> {
        PollBegin { gate: self }
    }

    /// After a matching Begin, wait for the note. Other messages are acked
    /// false. `None` means the channel closed.
    pub(crate) async fn wait_reason(&mut self) -> Option<String> {
        let generation = self.generation;
        loop {
            let msg = self.rx.recv().await?;
            match msg {
                PhaseMsg::Reason {
                    generation: got,
                    text,
                    ack,
                } => {
                    if got == generation {
                        let _ = ack.send(true);
                        return Some(text);
                    }
                    let _ = ack.send(false);
                }
                PhaseMsg::Begin { ack, .. } => {
                    let _ = ack.send(false);
                }
            }
        }
    }
}

/// Cancellation-safe begin wait. Dropped before a matching Begin leaves
/// that message in the channel.
pub(crate) struct PollBegin<'a> {
    gate: &'a mut PhaseGate,
}

impl Future for PollBegin<'_> {
    type Output = bool;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let gate = &mut self.get_mut().gate;
        let generation = gate.generation;
        let kind = gate.kind;
        loop {
            match gate.rx.poll_recv(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(None) => return Poll::Ready(false),
                Poll::Ready(Some(PhaseMsg::Begin {
                    generation: got,
                    kind: got_kind,
                    ack,
                })) => {
                    let ok = got == generation && got_kind == kind;
                    let _ = ack.send(ok);
                    if ok {
                        return Poll::Ready(true);
                    }
                }
                Poll::Ready(Some(PhaseMsg::Reason { ack, .. })) => {
                    let _ = ack.send(false);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_matching_begin_then_reason_is_delivered_once() {
        let mut gate = PhaseGate::register("run-phase-test-1");
        gate.enter(PhaseKind::Think);
        let slot = slot_for("run-phase-test-1").expect("registered");
        let generation = slot
            .published
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .generation;
        let (ack_tx, ack_rx) = oneshot::channel();
        slot.tx
            .try_send(PhaseMsg::Begin {
                generation: generation.wrapping_add(9),
                kind: PhaseKind::Think,
                ack: ack_tx,
            })
            .expect("queued");
        let (ack_tx, ack_rx_ok) = oneshot::channel();
        slot.tx
            .try_send(PhaseMsg::Begin {
                generation,
                kind: PhaseKind::Think,
                ack: ack_tx,
            })
            .expect("queued");
        assert!(gate.poll_begin().await, "matching begin");
        assert_eq!(ack_rx.await.expect("stale ack"), false);
        assert_eq!(ack_rx_ok.await.expect("fresh ack"), true);
        let (reason_tx, reason_rx) = oneshot::channel();
        slot.tx
            .try_send(PhaseMsg::Reason {
                generation,
                text: "KEEP-SKIP-NOTE".into(),
                ack: reason_tx,
            })
            .expect("queued");
        assert_eq!(
            gate.wait_reason().await.as_deref(),
            Some("KEEP-SKIP-NOTE")
        );
        assert_eq!(reason_rx.await.expect("reason ack"), true);
        drop(gate);
        assert!(slot_for("run-phase-test-1").is_none(), "drop removes the slot");
    }
}
