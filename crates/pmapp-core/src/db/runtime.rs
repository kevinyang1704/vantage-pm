//! Native SQLite repository runtime (E9-FR2, E9-FR3, E9-FR6, E9-AR3, E9-AR4).
//!
//! The `RepositoryRuntime` owns the single SQLite connection and applies
//! commands strictly serially through a Tokio actor queue. Writes are
//! serialized FIFO in arrival order (E9-FR12); the actor holds the write
//! connection exclusively.

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::{mpsc, oneshot};

use crate::protocol::commands::{ProductCommand, ProductCommandResult, RepositoryOpenResult};
use crate::protocol::errors::RepositoryError;

use crate::db::handler;
use crate::db::collaboration::{self, OutboxEntry, OutboxState, RemoteCommand, Rejection, RebaseOutcome};
use crate::db::schema::{CURRENT_SCHEMA_VERSION, PMAPP_APPLICATION_ID};
use crate::db::workspace::{
    self, WorkspaceMutation, WorkspaceMutationResult, WorkspaceRegistry,
};

/// App-managed data directory layout (E9-FR6):
/// - production: `<app-data>/pmapp.sqlite`
/// - development: `<app-data>/pmapp-dev.sqlite`
pub const PRODUCTION_DB_FILE: &str = "pmapp.sqlite";
pub const DEVELOPMENT_DB_FILE: &str = "pmapp-dev.sqlite";

/// Durable marker written before a restore swaps the database; while it
/// exists, `open()` refuses to open or create the database.
pub const RESTORE_RECOVERY_MARKER_SUFFIX: &str = ".restore-pending";

/// `pmapp.sqlite` -> `pmapp.sqlite.restore-pending` (whole file name).
pub fn restore_recovery_marker_path(db_path: &Path) -> PathBuf {
    let mut name = db_path.as_os_str().to_os_string();
    name.push(RESTORE_RECOVERY_MARKER_SUFFIX);
    PathBuf::from(name)
}

// ── Read models (raw row surfaces; the TS domain projects them) ────────────

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRow {
    pub id: String,
    pub name: String,
    pub revision: i64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeRow {
    pub id: String,
    pub parent_id: Option<String>,
    pub title: String,
    pub body_text: Option<String>,
    pub position: i64,
    pub node_type: Option<String>,
    pub start_date: Option<String>,
    pub end_date: Option<String>,
    pub duration_days: Option<i64>,
    pub schedule_source_mode: Option<String>,
    pub completed: bool,
    pub effort_points: Option<i64>,
    /// Story 26.5: points done; appended after `effort_points` so migrated
    /// and fresh databases read the same column order.
    pub effort_points_done: Option<i64>,
    pub strategic_weight: Option<i64>,
    pub phase_id: Option<String>,
    pub delivery_status: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhaseRow {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub position: i64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlockEdgeRow {
    pub id: String,
    pub project_id: String,
    pub source_node_id: String,
    pub target_node_id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomFieldRow {
    pub node_id: String,
    pub field_key: String,
    pub field_value: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DismissalRow {
    pub project_id: String,
    pub finding_id: String,
    pub finding_kind: String,
    pub target_id: String,
    pub fingerprint: String,
    pub dismissed_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AffectedReasonRow {
    pub id: String,
    pub project_id: String,
    pub affected_node_id: String,
    pub causal_node_id: String,
    pub causal_node_title: String,
    pub delta_days: i64,
    pub causal_date_summary: String,
    pub created_at: String,
    pub acknowledged_at: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeOpenQuestionRow {
    pub id: String,
    pub project_id: String,
    pub node_id: String,
    pub question_text: String,
    pub status: String,
    pub decision_text: Option<String>,
    pub position: i64,
    #[serde(rename = "resolvedAtISO", alias = "resolvedAtIso")]
    pub resolved_at_iso: Option<String>,
    #[serde(rename = "createdAtISO", alias = "createdAtIso")]
    pub created_at_iso: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewStateRow {
    pub project_id: String,
    pub view_id: String,
    pub view_state_revision: i64,
    pub collapsed_node_ids: String,
    pub zoom_root_id: Option<String>,
    pub scroll_top: f64,
    pub focused_theme_id: Option<String>,
    pub date_window_start: Option<String>,
    pub date_window_end: Option<String>,
    pub granularity: Option<String>,
    /// Visual-tree viewport pan offset (E10-AR9).
    pub pan_x: f64,
    /// Visual-tree viewport pan offset (E10-AR9).
    pub pan_y: f64,
    /// Visual-tree viewport scale (E10-AR9).
    pub scale: f64,
    /// Side-navigation collapsed presentation, per project + view (E15-AR2).
    pub nav_collapsed: bool,
}

/// Everything the webview needs to project an `OutlineReadModel` /
/// `AnalysisSnapshotRequest` for one project.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSnapshotRows {
    pub project_id: String,
    pub project_name: String,
    pub revision: i64,
    pub nodes: Vec<NodeRow>,
    pub phases: Vec<PhaseRow>,
    pub unlock_edges: Vec<UnlockEdgeRow>,
    pub custom_fields: Vec<CustomFieldRow>,
    pub type_template_fields: Vec<TypeTemplateFieldRow>,
    pub dismissals: Vec<DismissalRow>,
    pub affected_reasons: Vec<AffectedReasonRow>,
    pub open_questions: Vec<NodeOpenQuestionRow>,
    /// Optional project-owned forecast plan (Epic 18, Story 18.2). None when the
    /// project has no plan; carried so the native build has full parity with
    /// the browser `queryAnalysisSnapshot` / portable snapshot.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forecast_plan: Option<ForecastPlanRow>,
    /// Set when the stored plan exists but a cell cannot be read (corrupt
    /// JSON or a shape the DTOs reject). The plan is then omitted — never
    /// read as an empty plan or an empty roster — and the rest of the
    /// snapshot stays usable, so coherence analysis keeps running. Mirrors
    /// the browser's `forecastPlanError` (`FORECAST_PLAN_CORRUPT: <column>`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forecast_plan_error: Option<String>,
    /// Saved historical trade-off scenarios (Epic 20, Story 20.4). Opaque
    /// validated JSON records — inputs only, reproduced verbatim.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub forecast_scenarios: Vec<serde_json::Value>,
}

/// A parallel group as stored in `forecast_plans.parallel_groups` JSON.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForecastParallelGroupDto {
    pub feature_ids: Vec<String>,
}

/// The project-owned forecast plan, flattened for the webview (mirrors the
/// TS native snapshot `forecastPlan` shape). Epic 18, Story 18.2.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForecastPlanRow {
    pub selected_feature_ids: Vec<String>,
    pub parallel_groups: Vec<ForecastParallelGroupDto>,
    /// Forecast-owned explicitly-blocked Feature IDs (Epic 20, Story 20.1).
    #[serde(default)]
    pub blocked_feature_ids: Vec<String>,
    pub points_per_sprint: Option<i64>,
    pub sprint_length_days: Option<i64>,
    pub cadence: String,
    pub start_sprint_ordinal: Option<i64>,
    pub start_date: Option<String>,
    pub policy_version: String,
    /// The node hierarchy level this plan operates at (Epic 21, Story 21.7).
    /// Missing/unparseable values normalize to `"Feature"` on read.
    #[serde(default = "default_planning_level")]
    pub planning_level: String,
    #[serde(default)]
    pub roster: Vec<crate::protocol::commands::ForecastPersonDto>,
    #[serde(default)]
    pub assignments: std::collections::HashMap<String, Vec<String>>,
    /// The Delivery Board's sprint plan (hand placements and per-sprint
    /// capacities), canonical JSON. Null on a row without the column.
    #[serde(default)]
    pub sprint_plan: serde_json::Value,
}

fn default_planning_level() -> String {
    "Feature".to_string()
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeTemplateFieldRow {
    pub node_type: String,
    pub field_key: String,
    pub field_label: String,
    pub position: i64,
}

/// Validated portable snapshot for atomic batch import (E13 Task 4).
/// Mirrors the TS `PortableProjectSnapshot` collections.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableImportSnapshot {
    pub project_id: String,
    pub project_name: String,
    pub project_revision: i64,
    pub phases: Vec<PortablePhaseDto>,
    pub nodes: Vec<PortableNodeDto>,
    pub node_custom_fields: Vec<PortableCustomFieldDto>,
    pub type_template_fields: Vec<PortableTypeTemplateDto>,
    pub unlock_edges: Vec<PortableUnlockEdgeDto>,
    pub finding_dismissals: Vec<PortableDismissalDto>,
    pub affected_reasons: Vec<PortableAffectedReasonDto>,
    pub open_questions: Vec<PortableNodeOpenQuestionDto>,
    /// Optional forecast plan (Epic 18, Story 18.2). Validated by the webview
    /// before dispatch; written inside the one import transaction.
    #[serde(default)]
    pub forecast_plan: Option<ForecastPlanRow>,
    /// Saved historical scenarios (Epic 20, Story 20.4). Validated by the
    /// webview; written inside the one import transaction.
    #[serde(default)]
    pub forecast_scenarios: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortablePhaseDto {
    pub id: String,
    pub name: String,
    pub position: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableNodeDto {
    pub id: String,
    pub parent_id: Option<String>,
    pub title: String,
    pub body_text: Option<String>,
    pub position: String,
    pub node_type: Option<String>,
    pub start_date: Option<String>,
    pub end_date: Option<String>,
    pub duration_days: Option<i64>,
    pub schedule_source_mode: Option<String>,
    pub completed: bool,
    pub effort_points: Option<i64>,
    /// Story 26.5, portable v9: absent in older files; `#[serde(default)]`
    /// reads it back as None ("not recorded").
    #[serde(default)]
    pub effort_points_done: Option<i64>,
    pub strategic_weight: Option<i64>,
    pub phase_id: Option<String>,
    pub delivery_status: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableCustomFieldDto {
    pub node_id: String,
    pub field_key: String,
    pub field_value: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableTypeTemplateDto {
    pub node_type: String,
    pub field_key: String,
    pub field_label: String,
    pub position: i64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableUnlockEdgeDto {
    pub id: String,
    pub source_node_id: String,
    pub target_node_id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableDismissalDto {
    pub finding_id: String,
    pub finding_kind: String,
    pub target_id: String,
    pub fingerprint: String,
    pub dismissed_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableAffectedReasonDto {
    pub id: String,
    pub affected_node_id: String,
    pub causal_node_id: String,
    pub causal_node_title: String,
    pub delta_days: i64,
    pub causal_date_summary: String,
    pub created_at: String,
    pub acknowledged_at: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableNodeOpenQuestionDto {
    pub id: String,
    pub node_id: String,
    pub question_text: String,
    pub status: String,
    pub decision_text: Option<String>,
    pub position: String,
    #[serde(rename = "resolvedAtISO", alias = "resolvedAtIso")]
    pub resolved_at_iso: Option<String>,
    #[serde(rename = "createdAtISO", alias = "createdAtIso")]
    pub created_at_iso: String,
}

/// Runtime state sampled when a restore takes exclusive ownership.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RestoreBeginState {
    pub was_open: bool,
    pub was_paused: bool,
}

/// Messages flowing through the single-writer actor queue.
enum ActorCommand {
    LocalFile { operation: String, input: serde_json::Value, reply: oneshot::Sender<Result<serde_json::Value,RepositoryError>> },
    Apply {
        command: ProductCommand,
        reply: oneshot::Sender<Result<ProductCommandResult, RepositoryError>>,
    },
    Open {
        reply: oneshot::Sender<Result<RepositoryOpenResult, RepositoryError>>,
    },
    /// Opens a restored database without `SQLITE_OPEN_CREATE`.
    OpenAfterRestore {
        reply: oneshot::Sender<Result<RepositoryOpenResult, RepositoryError>>,
    },
    Close {
        reply: oneshot::Sender<Result<(), RepositoryError>>,
    },
    /// Restore-internal close; only allowed while restoring.
    CloseForRestore {
        reply: oneshot::Sender<Result<(), RepositoryError>>,
    },
    /// Drops the connection only after a complete WAL truncation checkpoint.
    CheckpointAndClose {
        reply: oneshot::Sender<Result<(), RepositoryError>>,
    },
    PauseIntake {
        reply: oneshot::Sender<Result<(), RepositoryError>>,
    },
    ResumeIntake {
        reply: oneshot::Sender<Result<(), RepositoryError>>,
    },
    /// Pauses intake and rejects `Open`/`ResumeIntake`/`Close` until `FinishRestore`.
    BeginRestore {
        reply: oneshot::Sender<Result<RestoreBeginState, RepositoryError>>,
    },
    FinishRestore {
        resume_intake: bool,
        reply: oneshot::Sender<Result<(), RepositoryError>>,
    },
    QueryProjects {
        reply: oneshot::Sender<Result<Vec<ProjectRow>, RepositoryError>>,
    },
    QueryProjectSnapshot {
        project_id: String,
        reply: oneshot::Sender<Result<ProjectSnapshotRows, RepositoryError>>,
    },
    QueryViewState {
        project_id: String,
        view_id: String,
        reply: oneshot::Sender<Result<Option<ViewStateRow>, RepositoryError>>,
    },
    UpsertViewState {
        project_id: String,
        view_id: String,
        row: ViewStateRow,
        reply: oneshot::Sender<Result<(), RepositoryError>>,
    },
    QueryIdeaPad {
        project_id: String,
        reply: oneshot::Sender<Result<super::idea_pad::IdeaPadRecord, RepositoryError>>,
    },
    SaveIdeaPad {
        project_id: String,
        base_revision: i64,
        document_json: String,
        reply: oneshot::Sender<Result<super::idea_pad::IdeaPadSaveResult, RepositoryError>>,
    },
    BatchImportPortable {
        snapshot: PortableImportSnapshot,
        local_file_state_json: Option<String>,
        reply: oneshot::Sender<Result<serde_json::Value, RepositoryError>>,
    },
    // ── Epic 17: workspace registry ────────────────────────────────
    ApplyProductCommandBatch {
        commands: Vec<ProductCommand>,
        reply: oneshot::Sender<Result<Vec<ProductCommandResult>, RepositoryError>>,
    },
    InstallCollaborationSnapshot {
        project_id: String,
        envelope: crate::protocol::recovery::RecoveryEnvelope,
        archived_at_iso: String,
        reply: oneshot::Sender<Result<super::recovery_install::InstallOutcome, RepositoryError>>,
    },
    ReadOutbox { project_id: String, reply: oneshot::Sender<Result<OutboxState, RepositoryError>> },
    ReadHistory { project_id: String, before: Option<i64>, limit: i64, reply: oneshot::Sender<Result<Vec<collaboration::HistoryRow>, RepositoryError>> },
    ForgetCollaboration { project_id: String, reply: oneshot::Sender<Result<(), RepositoryError>> },
    DiscardOutbox { project_id: String, command_id: String, reply: oneshot::Sender<Result<(), RepositoryError>> },
    CommitWithOutbox { project_id: String, command: ProductCommand, entry: OutboxEntry, reply: oneshot::Sender<Result<ProductCommandResult, RepositoryError>> },
    CommitGroup { project_id: String, entries: Vec<OutboxEntry>, reply: oneshot::Sender<Result<Vec<ProductCommandResult>, RepositoryError>> },
    Rebase { project_id: String, remote: RemoteCommand, survivors: Vec<OutboxEntry>, rejected: Vec<Rejection>, reply: oneshot::Sender<Result<RebaseOutcome, RepositoryError>> },
    QueryWorkspaceRegistry {
        reply: oneshot::Sender<Result<WorkspaceRegistry, RepositoryError>>,
    },
    MutateWorkspace {
        mutation: WorkspaceMutation,
        reply: oneshot::Sender<Result<WorkspaceMutationResult, RepositoryError>>,
    },
}

/// The native repository actor handle. Clonable; sends commands to the queue.
#[derive(Clone)]
pub struct RepositoryRuntime {
    sender: mpsc::Sender<ActorCommand>,
    open: Arc<AtomicBool>,
    intake_paused: Arc<AtomicBool>,
    /// Serializes restore transactions end to end.
    restore_lock: Arc<tokio::sync::Mutex<()>>,
}

impl RepositoryRuntime {
    /// Creates a runtime bound to the given database file path.
    pub fn new(db_path: PathBuf) -> Self {
        let (sender, receiver) = mpsc::channel(256);
        let open = Arc::new(AtomicBool::new(false));
        let intake_paused = Arc::new(AtomicBool::new(false));

        // Spawn the actor on the ambient Tokio runtime. The desktop composition
        // hosts a multi-threaded reactor (Tauri's async runtime), so the actor
        // shares the app-lifetime reactor; `pmapp-core` itself stays free of any
        // Tauri dependency.
        tokio::spawn(run_actor(receiver, db_path, open.clone(), intake_paused.clone()));

        RepositoryRuntime {
            sender,
            open,
            intake_paused,
            restore_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    /// Restores take this permit before sampling any runtime state.
    pub async fn lock_restore(&self) -> tokio::sync::OwnedMutexGuard<()> {
        self.restore_lock.clone().lock_owned().await
    }

    pub async fn local_file_operation(&self, operation:String, input:serde_json::Value)->Result<serde_json::Value,RepositoryError>{
        let(reply,rx)=oneshot::channel();self.sender.send(ActorCommand::LocalFile{operation,input,reply}).await.map_err(|_|RepositoryError::Internal)?;rx.await.map_err(|_|RepositoryError::Internal)?
    }
    pub async fn apply_product_command_batch(
        &self,
        commands: Vec<ProductCommand>,
    ) -> Result<Vec<ProductCommandResult>, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender.send(ActorCommand::ApplyProductCommandBatch { commands, reply })
            .await.map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    pub async fn install_collaboration_snapshot(
        &self,
        project_id: String,
        envelope: crate::protocol::recovery::RecoveryEnvelope,
        archived_at_iso: String,
    ) -> Result<super::recovery_install::InstallOutcome, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender.send(ActorCommand::InstallCollaborationSnapshot { project_id, envelope, archived_at_iso, reply })
            .await.map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    /// Reads and quarantines corrupt collaboration rows on the repository actor.
    pub async fn read_outbox(&self, project_id: String) -> Result<OutboxState, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender.send(ActorCommand::ReadOutbox { project_id, reply })
            .await.map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    /// Confirmed activity history for the current stream epoch (27.8).
    pub async fn read_history(&self, project_id: String, before: Option<i64>, limit: i64) -> Result<Vec<collaboration::HistoryRow>, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender.send(ActorCommand::ReadHistory { project_id, before, limit, reply })
            .await.map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    /// The owner stopped sharing: drop the project's sync state (keeps rejected work).
    pub async fn forget_collaboration(&self, project_id: String) -> Result<(), RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender.send(ActorCommand::ForgetCollaboration { project_id, reply })
            .await.map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    pub async fn discard_outbox(&self, project_id: String, command_id: String) -> Result<(), RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender.send(ActorCommand::DiscardOutbox { project_id, command_id, reply })
            .await.map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    pub async fn commit_with_outbox(
        &self, project_id: String, command: ProductCommand, entry: OutboxEntry,
    ) -> Result<ProductCommandResult, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender.send(ActorCommand::CommitWithOutbox { project_id, command, entry, reply })
            .await.map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    /// A composite gesture's members + outbox entries in one actor transaction.
    pub async fn commit_group_with_outbox(&self, project_id: String, entries: Vec<OutboxEntry>) -> Result<Vec<ProductCommandResult>, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender.send(ActorCommand::CommitGroup { project_id, entries, reply })
            .await.map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    pub async fn rebase(
        &self, project_id: String, remote: RemoteCommand,
        survivors: Vec<OutboxEntry>, rejected: Vec<Rejection>,
    ) -> Result<RebaseOutcome, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender.send(ActorCommand::Rebase { project_id, remote, survivors, rejected, reply })
            .await.map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    /// Opens (or reopens) the SQLite database with the configured pragmas.
    pub async fn open(&self) -> Result<RepositoryOpenResult, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender
            .send(ActorCommand::Open { reply })
            .await
            .map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    /// Applies a command serially (FIFO).
    pub async fn apply(&self, command: ProductCommand) -> Result<ProductCommandResult, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender
            .send(ActorCommand::Apply { command, reply })
            .await
            .map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    async fn request<T>(
        &self,
        command: impl FnOnce(oneshot::Sender<Result<T, RepositoryError>>) -> ActorCommand,
    ) -> Result<T, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender.send(command(reply)).await.map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    /// Opens a restored database: never creates it, rejects an empty schema.
    pub async fn open_after_restore(&self) -> Result<RepositoryOpenResult, RepositoryError> {
        self.request(|reply| ActorCommand::OpenAfterRestore { reply }).await
    }

    /// Closes only after the WAL is fully truncated; otherwise stays open.
    pub async fn checkpoint_and_close(&self) -> Result<(), RepositoryError> {
        self.request(|reply| ActorCommand::CheckpointAndClose { reply }).await
    }

    /// Closes the connection after draining pending commands.
    pub async fn close(&self) -> Result<(), RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender
            .send(ActorCommand::Close { reply })
            .await
            .map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    /// Closes the connection during a restore (ordinary `close` is rejected then).
    pub async fn close_for_restore(&self) -> Result<(), RepositoryError> {
        self.request(|reply| ActorCommand::CloseForRestore { reply }).await
    }

    /// Pauses command intake (shutdown lifecycle). Drains in-flight first.
    pub async fn pause_intake(&self) -> Result<(), RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender
            .send(ActorCommand::PauseIntake { reply })
            .await
            .map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    /// Resumes command intake.
    pub async fn resume_intake(&self) -> Result<(), RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender
            .send(ActorCommand::ResumeIntake { reply })
            .await
            .map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    /// Enqueues `ResumeIntake` synchronously onto the actor's FIFO queue
    /// without awaiting. Intended for `Drop` guards so intake restoration is
    /// ordered strictly before any command submitted after the guard drops.
    ///
    /// Returns `false` when the queue is momentarily full or the actor is gone;
    /// callers that must not lose the resume should fall back to
    /// `resume_intake()` on a Tokio task.
    pub fn try_resume_intake(&self) -> bool {
        let (reply, _rx) = oneshot::channel();
        self.sender
            .try_send(ActorCommand::ResumeIntake { reply })
            .is_ok()
    }

    /// Enters restore mode (pauses intake, blocks ordinary open/resume).
    pub async fn begin_restore(&self) -> Result<RestoreBeginState, RepositoryError> {
        self.request(|reply| ActorCommand::BeginRestore { reply }).await
    }

    /// Leaves restore mode; resuming with no open connection is an error.
    pub async fn finish_restore(&self, resume_intake: bool) -> Result<(), RepositoryError> {
        self.request(|reply| ActorCommand::FinishRestore { resume_intake, reply }).await
    }

    pub fn is_open(&self) -> bool {
        self.open.load(Ordering::SeqCst)
    }

    pub fn is_intake_paused(&self) -> bool {
        self.intake_paused.load(Ordering::SeqCst)
    }

    /// Atomically batch-imports a validated portable snapshot (E13 Task 4).
    /// One transaction; any failure rolls back and leaves existing projects
    /// unchanged. Returns the typed outcome matching the TS contract.
    pub async fn batch_import_portable(
        &self,
        snapshot: PortableImportSnapshot,
    ) -> Result<serde_json::Value, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender
            .send(ActorCommand::BatchImportPortable { snapshot, local_file_state_json: None, reply })
            .await
            .map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    pub async fn batch_import_portable_with_state(&self,snapshot:PortableImportSnapshot,local_file_state_json:Option<String>)->Result<serde_json::Value,RepositoryError>{
       let(reply,rx)=oneshot::channel();self.sender.send(ActorCommand::BatchImportPortable{snapshot,local_file_state_json,reply}).await.map_err(|_|RepositoryError::Internal)?;rx.await.map_err(|_|RepositoryError::Internal)?
    }
    /// Lists projects (id, name, revision) ordered by name.
    pub async fn query_projects(&self) -> Result<Vec<ProjectRow>, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender
            .send(ActorCommand::QueryProjects { reply })
            .await
            .map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    /// Reads all rows needed to project one project's read models.
    pub async fn query_project_snapshot(
        &self,
        project_id: String,
    ) -> Result<ProjectSnapshotRows, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender
            .send(ActorCommand::QueryProjectSnapshot { project_id, reply })
            .await
            .map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    /// Reads one view-state row.
    pub async fn query_view_state(
        &self,
        project_id: String,
        view_id: String,
    ) -> Result<Option<ViewStateRow>, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender
            .send(ActorCommand::QueryViewState { project_id, view_id, reply })
            .await
            .map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    /// Upserts a view-state row (view state lives on an isolated lane; it does
    /// not touch domain revisions).
    pub async fn upsert_view_state(
        &self,
        project_id: String,
        view_id: String,
        row: ViewStateRow,
    ) -> Result<(), RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender
            .send(ActorCommand::UpsertViewState { project_id, view_id, row, reply })
            .await
            .map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    /// Reads the project's Idea Pad; an unsaved pad is revision 0.
    pub async fn query_idea_pad(&self, project_id: String) -> Result<super::idea_pad::IdeaPadRecord, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender
            .send(ActorCommand::QueryIdeaPad { project_id, reply })
            .await
            .map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    /// Saves the Idea Pad over `base_revision`; never touches domain revisions.
    pub async fn save_idea_pad(
        &self,
        project_id: String,
        base_revision: i64,
        document_json: String,
    ) -> Result<super::idea_pad::IdeaPadSaveResult, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender
            .send(ActorCommand::SaveIdeaPad { project_id, base_revision, document_json, reply })
            .await
            .map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    /// Lists workspaces with project counts, plus the active workspace id.
    pub async fn query_workspace_registry(&self) -> Result<WorkspaceRegistry, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender
            .send(ActorCommand::QueryWorkspaceRegistry { reply })
            .await
            .map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }

    /// Applies one workspace mutation. Goes through the same serial actor
    /// queue as product commands, so a workspace write can never interleave
    /// with a command that reads workspace membership.
    pub async fn mutate_workspace(
        &self,
        mutation: WorkspaceMutation,
    ) -> Result<WorkspaceMutationResult, RepositoryError> {
        let (reply, rx) = oneshot::channel();
        self.sender
            .send(ActorCommand::MutateWorkspace { mutation, reply })
            .await
            .map_err(|_| RepositoryError::Internal)?;
        rx.await.map_err(|_| RepositoryError::Internal)?
    }
}

/// Best-effort checkpoint, then drops the connection.
fn close_connection(conn: &mut Option<Connection>, open: &AtomicBool) -> Result<(), RepositoryError> {
    if let Some(c) = conn.take() {
        let _ = c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }
    open.store(false, Ordering::SeqCst);
    Ok(())
}

async fn run_actor(
    mut receiver: mpsc::Receiver<ActorCommand>,
    db_path: PathBuf,
    open: Arc<AtomicBool>,
    intake_paused: Arc<AtomicBool>,
) {
    let mut conn: Option<Connection> = None;
    let mut paused = false;
    let mut restoring = false;

    while let Some(msg) = receiver.recv().await {
        match msg {
            ActorCommand::Open { reply } => {
                if restoring {
                    let _ = reply.send(Err(RepositoryError::ShuttingDown));
                    continue;
                }
                // Never open (or create) a store an interrupted restore left behind.
                if restore_recovery_marker_path(&db_path).exists() {
                    paused = true;
                    intake_paused.store(true, Ordering::SeqCst);
                    if conn.is_none() {
                        open.store(false, Ordering::SeqCst);
                    }
                    let _ = reply.send(Err(RepositoryError::restore_recovery_required()));
                    continue;
                }
                let result = open_connection(&mut conn, &db_path, true);
                if result.is_ok() {
                    open.store(true, Ordering::SeqCst);
                }
                let _ = reply.send(result);
            }
            ActorCommand::OpenAfterRestore { reply } => {
                let result = open_connection(&mut conn, &db_path, false);
                if result.is_ok() {
                    open.store(true, Ordering::SeqCst);
                }
                let _ = reply.send(result);
            }
            ActorCommand::Apply { command, reply } => {
                if paused {
                    let _ = reply.send(Err(RepositoryError::ShuttingDown));
                    continue;
                }
                let result = match &mut conn {
                    Some(c) => handler::apply(c, command),
                    None => Err(RepositoryError::StorageNotReady),
                };
                let _ = reply.send(result);
            }
            ActorCommand::ApplyProductCommandBatch { commands, reply } => {
                let result = if paused { Err(RepositoryError::ShuttingDown) } else {
                    match &mut conn {
                        Some(connection) => handler::apply_batch(connection, commands),
                        None => Err(RepositoryError::StorageNotReady),
                    }
                };
                let _ = reply.send(result);
            }
            ActorCommand::InstallCollaborationSnapshot { project_id, envelope, archived_at_iso, reply } => {
                let result = if paused { Err(RepositoryError::ShuttingDown) } else {
                    match &mut conn {
                        Some(connection) => super::recovery_install::install(connection, &project_id, envelope, &archived_at_iso),
                        None => Err(RepositoryError::StorageNotReady),
                    }
                };
                let _ = reply.send(result);
            }
            ActorCommand::ReadOutbox { project_id, reply } => {
                let result = if paused { Err(RepositoryError::ShuttingDown) } else {
                    match &mut conn {
                        Some(c) => collaboration::read(c, &project_id),
                        None => Err(RepositoryError::StorageNotReady),
                    }
                };
                let _ = reply.send(result);
            }
            ActorCommand::ReadHistory { project_id, before, limit, reply } => {
                let result = if paused { Err(RepositoryError::ShuttingDown) } else {
                    match &conn {
                        Some(c) => collaboration::read_history(c, &project_id, before, limit),
                        None => Err(RepositoryError::StorageNotReady),
                    }
                };
                let _ = reply.send(result);
            }
            ActorCommand::ForgetCollaboration { project_id, reply } => {
                let result = if paused { Err(RepositoryError::ShuttingDown) } else {
                    match &mut conn {
                        Some(c) => collaboration::forget(c, &project_id),
                        None => Err(RepositoryError::StorageNotReady),
                    }
                };
                let _ = reply.send(result);
            }
            ActorCommand::DiscardOutbox { project_id, command_id, reply } => {
                let result = if paused { Err(RepositoryError::ShuttingDown) } else {
                    match &mut conn {
                        Some(c) => collaboration::discard(c, &project_id, &command_id),
                        None => Err(RepositoryError::StorageNotReady),
                    }
                };
                let _ = reply.send(result);
            }
            ActorCommand::CommitWithOutbox { project_id, command, entry, reply } => {
                let result = if paused { Err(RepositoryError::ShuttingDown) } else {
                    match &mut conn {
                        Some(c) => collaboration::commit(c, &project_id, command, entry),
                        None => Err(RepositoryError::StorageNotReady),
                    }
                };
                let _ = reply.send(result);
            }
            ActorCommand::CommitGroup { project_id, entries, reply } => {
                let result = if paused { Err(RepositoryError::ShuttingDown) } else {
                    match &mut conn {
                        Some(c) => collaboration::commit_group(c, &project_id, entries),
                        None => Err(RepositoryError::StorageNotReady),
                    }
                };
                let _ = reply.send(result);
            }
            ActorCommand::Rebase { project_id, remote, survivors, rejected, reply } => {
                let result = if paused { Err(RepositoryError::ShuttingDown) } else {
                    match &mut conn {
                        Some(c) => collaboration::rebase(c, &project_id, remote, survivors, rejected),
                        None => Err(RepositoryError::StorageNotReady),
                    }
                };
                let _ = reply.send(result);
            }
            ActorCommand::PauseIntake { reply } => {
                paused = true;
                intake_paused.store(true, Ordering::SeqCst);
                let _ = reply.send(Ok(()));
            }
            ActorCommand::ResumeIntake { reply } => {
                if restoring {
                    let _ = reply.send(Err(RepositoryError::ShuttingDown));
                    continue;
                }
                paused = false;
                intake_paused.store(false, Ordering::SeqCst);
                let _ = reply.send(Ok(()));
            }
            ActorCommand::BeginRestore { reply } => {
                let state = RestoreBeginState { was_open: conn.is_some(), was_paused: paused };
                restoring = true;
                paused = true;
                intake_paused.store(true, Ordering::SeqCst);
                let _ = reply.send(Ok(state));
            }
            ActorCommand::FinishRestore { resume_intake, reply } => {
                restoring = false;
                let result = if !resume_intake {
                    Ok(())
                } else if conn.is_some() {
                    paused = false;
                    intake_paused.store(false, Ordering::SeqCst);
                    Ok(())
                } else {
                    Err(RepositoryError::restore_recovery_required())
                };
                let _ = reply.send(result);
            }
            ActorCommand::Close { reply } => {
                let result = if restoring { Err(RepositoryError::ShuttingDown) } else { close_connection(&mut conn, &open) };
                let _ = reply.send(result);
            }
            ActorCommand::CloseForRestore { reply } => {
                let result = if restoring { close_connection(&mut conn, &open) } else { Err(RepositoryError::ShuttingDown) };
                let _ = reply.send(result);
            }
            ActorCommand::CheckpointAndClose { reply } => {
                let result = match conn.as_ref() {
                    Some(c) => checkpoint_and_close_connection(c),
                    None => Ok(()),
                };
                if result.is_ok() {
                    drop(conn.take());
                    open.store(false, Ordering::SeqCst);
                }
                let _ = reply.send(result);
            }
            ActorCommand::LocalFile { operation, input, reply } => {
                let result = if paused { Err(if matches!(operation.as_str(), "read" | "recovery") { RepositoryError::StorageNotReady } else { RepositoryError::ShuttingDown }) } else {match &mut conn {Some(c)=>super::local_file::operate(c,&operation,input),None=>Err(RepositoryError::StorageNotReady)}};
                let _=reply.send(result);
            }
            ActorCommand::QueryProjects { reply } => {
                let result = match &conn {
                    Some(c) => query_projects(c),
                    None => Err(RepositoryError::StorageNotReady),
                };
                let _ = reply.send(result);
            }
            ActorCommand::QueryWorkspaceRegistry { reply } => {
                let result = match &conn {
                    Some(c) => workspace::query_workspace_registry(c),
                    None => Err(RepositoryError::StorageNotReady),
                };
                let _ = reply.send(result);
            }
            ActorCommand::MutateWorkspace { mutation, reply } => {
                let result = if paused { Err(RepositoryError::ShuttingDown) } else {
                    match &mut conn {
                        Some(c) => workspace::mutate_workspace(c, mutation),
                        None => Err(RepositoryError::StorageNotReady),
                    }
                };
                let _ = reply.send(result);
            }
            ActorCommand::QueryProjectSnapshot { project_id, reply } => {
                let result = match &conn {
                    Some(c) => query_project_snapshot(c, &project_id),
                    None => Err(RepositoryError::StorageNotReady),
                };
                let _ = reply.send(result);
            }
            ActorCommand::QueryViewState { project_id, view_id, reply } => {
                let result = match &conn {
                    Some(c) => query_view_state(c, &project_id, &view_id),
                    None => Err(RepositoryError::StorageNotReady),
                };
                let _ = reply.send(result);
            }
            ActorCommand::UpsertViewState { project_id, view_id, row, reply } => {
                let result = if paused { Err(RepositoryError::ShuttingDown) } else {
                    match &mut conn {
                        Some(c) => upsert_view_state(c, &project_id, &view_id, &row),
                        None => Err(RepositoryError::StorageNotReady),
                    }
                };
                let _ = reply.send(result);
            }
            ActorCommand::QueryIdeaPad { project_id, reply } => {
                let result = match &conn {
                    Some(c) => super::idea_pad::query(c, &project_id),
                    None => Err(RepositoryError::StorageNotReady),
                };
                let _ = reply.send(result);
            }
            ActorCommand::SaveIdeaPad { project_id, base_revision, document_json, reply } => {
                let result = if paused { Err(RepositoryError::ShuttingDown) } else {
                    match &mut conn {
                        Some(c) => super::idea_pad::save(c, &project_id, base_revision, &document_json),
                        None => Err(RepositoryError::StorageNotReady),
                    }
                };
                let _ = reply.send(result);
            }
            ActorCommand::BatchImportPortable { snapshot, local_file_state_json, reply } => {
                let result = if paused { Err(RepositoryError::ShuttingDown) } else {
                    match &mut conn {
                        Some(c) => batch_import_portable_with_state(c, &snapshot, local_file_state_json.as_deref()),
                        None => Err(RepositoryError::StorageNotReady),
                    }
                };
                let _ = reply.send(result);
            }
        }
    }
}

/// Requires a complete WAL truncation; a busy checkpoint returns `Err` so the
/// committed frames stay in the WAL behind an open connection.
fn checkpoint_and_close_connection(conn: &Connection) -> Result<(), RepositoryError> {
    conn.pragma_update(None, "busy_timeout", 250).map_err(|_| RepositoryError::Internal)?;
    let checkpoint = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)));
    conn.pragma_update(None, "busy_timeout", 5000).map_err(|_| RepositoryError::Internal)?;
    // busy == 0 and no frames left (-1 when not in WAL mode).
    match checkpoint {
        Ok((0, log)) if log <= 0 => Ok(()),
        _ => Err(RepositoryError::Internal),
    }
}

pub(crate) fn open_connection(
    conn_slot: &mut Option<Connection>,
    db_path: &PathBuf,
    allow_create: bool,
) -> Result<RepositoryOpenResult, RepositoryError> {
    let flags = if allow_create {
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    };
    let mut conn = Connection::open_with_flags(db_path, flags).map_err(|_| RepositoryError::Internal)?;

    // Unsupported future schema: reject BEFORE any pragma that writes the
    // file (E9-FR11). `journal_mode` and `application_id` below rewrite the
    // header, so checking after them changed a newer writer's database — its
    // journal mode included — on the very path meant to leave it untouched
    // (Story 22.13, AC 22.13-4). Reading `user_version` does not write.
    let stored_version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|_| RepositoryError::Internal)?;
    if stored_version > CURRENT_SCHEMA_VERSION {
        return Err(RepositoryError::IntegrityFailed);
    }

    if !allow_create {
        // A restored file must already carry a schema; never initialize it.
        if stored_version <= 0 {
            return Err(RepositoryError::IntegrityFailed);
        }
        let stored_application_id: i64 = conn
            .query_row("PRAGMA application_id", [], |row| row.get(0))
            .map_err(|_| RepositoryError::Internal)?;
        if stored_application_id != PMAPP_APPLICATION_ID {
            return Err(RepositoryError::IntegrityFailed);
        }
    }

    // Mandatory pragmas (E9-FR2, E9-NFR4).
    conn.pragma_update(None, "journal_mode", "WAL").map_err(|_| RepositoryError::Internal)?;
    conn.pragma_update(None, "synchronous", "FULL").map_err(|_| RepositoryError::Internal)?;
    conn.pragma_update(None, "foreign_keys", "ON").map_err(|_| RepositoryError::Internal)?;
    conn.pragma_update(None, "busy_timeout", 5000).map_err(|_| RepositoryError::Internal)?;
    // The node_type CHECK is baked into legacy databases and cannot be
    // ALTERed; the type vocabulary is enforced in the domain layer instead.
    conn.pragma_update(None, "ignore_check_constraints", "ON").map_err(|_| RepositoryError::Internal)?;

    // Application identity (E9-AR4).
    conn.pragma_update(None, "application_id", PMAPP_APPLICATION_ID).map_err(|_| RepositoryError::Internal)?;
    let user_version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|_| RepositoryError::Internal)?;

    if user_version == 0 {
        // Fresh database — initialize schema and set version.
        let tx=conn.transaction().map_err(|_|RepositoryError::Internal)?;
        handler::initialize_schema(&tx).map_err(|_| RepositoryError::Internal)?;
        tx.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION).map_err(|_| RepositoryError::Internal)?;
        tx.commit().map_err(|_|RepositoryError::Internal)?;
    } else if user_version < CURRENT_SCHEMA_VERSION {
        // Story 9.5: verified pre-migration snapshot first, then ordered
        // idempotent migration transactions (E9-FR11).
        let pre_migration = db_path.with_extension(format!("pre-migration-v{user_version}.sqlite"));
        crate::backup::snapshot_to(db_path, &pre_migration)?;
        let decision = crate::migration::runner::run_migrations(&mut conn)
            .map_err(|_| RepositoryError::IntegrityFailed)?;
        if matches!(
            decision,
            crate::migration::runner::RecoveryDecision::FutureSchemaVersionBlocked { .. }
        ) {
            return Err(RepositoryError::IntegrityFailed);
        }
    } else if user_version > CURRENT_SCHEMA_VERSION {
        // Unsupported future schema: reject without mutation (E9-FR11).
        return Err(RepositoryError::IntegrityFailed);
    }

    // Epic 17: the one-time backfill that gives every project a workspace,
    // plus the guarantee that at least one workspace exists and the active
    // pointer resolves. Runs after schema init/migration on every path.
    workspace::ensure_default_workspace(&conn)?;

    // Routine open checks (E9-FR10 / E9-AR4): quick_check + foreign_key_check.
    let quick: String = conn
        .query_row("PRAGMA quick_check", [], |row| row.get(0))
        .map_err(|_| RepositoryError::IntegrityFailed)?;
    if quick != "ok" {
        return Err(RepositoryError::IntegrityFailed);
    }
    let fk_count: i64 = conn
        .prepare("PRAGMA foreign_key_check")
        .map_err(|_| RepositoryError::IntegrityFailed)?
        .query_map([], |_| Ok(()))
        .map_err(|_| RepositoryError::IntegrityFailed)?
        .count() as i64;
    if fk_count > 0 {
        return Err(RepositoryError::IntegrityFailed);
    }

    let sqlite_version: String = conn
        .query_row("SELECT sqlite_version()", [], |row| row.get(0))
        .map_err(|_| RepositoryError::Internal)?;

    *conn_slot = Some(conn);
    Ok(RepositoryOpenResult {
        project_id: String::new(),
        sqlite_version,
        application_id: PMAPP_APPLICATION_ID,
        user_version: CURRENT_SCHEMA_VERSION,
        ready: true,
    })
}

/// Column and `ON CONFLICT` uniqueness probes over every product, local-file,
/// collaboration, and recovery table. Each statement is prepared, never
/// executed, so a candidate that kept every column but lost a primary or unique
/// key the runtime writes target is refused before inspection or restore.
const REQUIRED_SCHEMA_PROBES: [&str; 33] = [
    "INSERT INTO workspaces(id, name, position) VALUES(?1, ?2, ?3) ON CONFLICT(id) DO NOTHING",
    "INSERT INTO app_settings(key, value) VALUES(?1, ?2) ON CONFLICT(key) DO NOTHING",
    "INSERT INTO projects(id, name, revision, workspace_id) VALUES(?1, ?2, ?3, ?4) ON CONFLICT(id) DO NOTHING",
    "INSERT INTO product_command_receipt(command_id, project_id, command_type, base_revision, target_revision, result_json, actor_id) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT(command_id) DO NOTHING",
    "INSERT INTO phases(id, project_id, name, position) VALUES(?1, ?2, ?3, ?4) ON CONFLICT(id) DO NOTHING",
    "INSERT INTO phases(id, project_id, name, position) VALUES(?1, ?2, ?3, ?4) ON CONFLICT(id, project_id) DO NOTHING",
    "INSERT INTO nodes(id, project_id, parent_id, title, body_text, position, node_type, start_date, end_date, duration_days, schedule_source_mode, completed, effort_points, effort_points_done, strategic_weight, phase_id, delivery_status) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17) ON CONFLICT(id) DO NOTHING",
    "INSERT INTO nodes(id, project_id, position) VALUES(?1, ?2, ?3) ON CONFLICT(id, project_id) DO NOTHING",
    "INSERT INTO nodes(id, project_id, parent_id, position) VALUES(?1, ?2, ?3, ?4) ON CONFLICT(project_id, IFNULL(parent_id, ''), position) DO NOTHING",
    "INSERT INTO node_custom_fields(project_id, node_id, field_key, field_value) VALUES(?1, ?2, ?3, ?4) ON CONFLICT(project_id, node_id, field_key) DO NOTHING",
    "INSERT INTO type_template_fields(project_id, node_type, field_key, field_label, position) VALUES(?1, ?2, ?3, ?4, ?5) ON CONFLICT(project_id, node_type, field_key) DO NOTHING",
    "INSERT INTO unlock_edges(id, project_id, source_node_id, target_node_id) VALUES(?1, ?2, ?3, ?4) ON CONFLICT(id) DO NOTHING",
    "INSERT INTO unlock_edges(id, project_id, source_node_id, target_node_id) VALUES(?1, ?2, ?3, ?4) ON CONFLICT(project_id, source_node_id, target_node_id) DO NOTHING",
    "INSERT INTO view_state(project_id, view_id, view_state_revision, collapsed_node_ids, zoom_root_id, scroll_top, focused_theme_id, date_window_start, date_window_end, granularity, pan_x, pan_y, scale, nav_collapsed) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14) ON CONFLICT(project_id, view_id) DO NOTHING",
    "INSERT INTO finding_dismissals(project_id, finding_id, finding_kind, target_id, fingerprint, dismissed_at) VALUES(?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(project_id, finding_kind, target_id, fingerprint) DO NOTHING",
    "INSERT INTO affected_reasons(id, project_id, affected_node_id, causal_node_id, causal_node_title, delta_days, causal_date_summary, created_at, acknowledged_at) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) ON CONFLICT(id) DO NOTHING",
    "INSERT INTO node_open_questions(id, project_id, node_id, question_text, status, decision_text, position, resolved_at_iso, created_at_iso) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) ON CONFLICT(id) DO NOTHING",
    "INSERT INTO forecast_plans(project_id, selected_feature_ids, parallel_groups, blocked_feature_ids, points_per_sprint, sprint_length_days, cadence, start_sprint_ordinal, start_date, policy_version, planning_level, roster, assignments, sprint_plan) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14) ON CONFLICT(project_id) DO NOTHING",
    "INSERT INTO forecast_scenarios(scenario_id, project_id, label, baseline_revision, baseline_fingerprint, policy_version, created_at_iso, baseline_json, patch_json) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) ON CONFLICT(scenario_id) DO NOTHING",
    "INSERT INTO local_file_state(project_id, state_json) VALUES(?1, ?2) ON CONFLICT(project_id) DO NOTHING",
    "INSERT INTO local_file_recovery(project_id, snapshot_json, state_json, applied_revision) VALUES(?1, ?2, ?3, ?4) ON CONFLICT(project_id) DO NOTHING",
    "INSERT INTO local_file_receipt(project_id, operation_id, payload_hash, revision) VALUES(?1, ?2, ?3, ?4) ON CONFLICT(project_id, operation_id) DO NOTHING",
    "INSERT INTO idea_pads(project_id, revision, document_json) VALUES(?1, ?2, ?3) ON CONFLICT(project_id) DO NOTHING",
    "INSERT INTO collaboration_outbox(project_id, command_id, command_json, commit_attempt_id, queued_at_iso, group_id, group_index) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT(project_id, command_id) DO NOTHING",
    "INSERT INTO collaboration_cursor(project_id, cursor, stream_epoch, recovery_required, recovery_reason) VALUES(?1, ?2, ?3, ?4, ?5) ON CONFLICT(project_id) DO NOTHING",
    "INSERT INTO collaboration_outbox_quarantine(project_id, command_id, raw_json, quarantined_at_iso) VALUES(?1, ?2, ?3, ?4) ON CONFLICT(project_id, command_id) DO NOTHING",
    "INSERT INTO collaboration_confirmed_state(project_id, snapshot_json) VALUES(?1, ?2) ON CONFLICT(project_id) DO NOTHING",
    "INSERT INTO collaboration_attempt_receipt(project_id, command_id, commit_attempt_id, command_json, result_json) VALUES(?1, ?2, ?3, ?4, ?5) ON CONFLICT(project_id, command_id, commit_attempt_id) DO NOTHING",
    "INSERT INTO collaboration_rejections(project_id, command_id, command_json, commit_attempt_id, queued_at_iso, reason) VALUES(?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(project_id, command_id) DO NOTHING",
    "INSERT INTO collaboration_quarantine_metadata(recovery_id, project_id, command_id, metadata_json) VALUES(?1, ?2, ?3, ?4) ON CONFLICT(recovery_id) DO NOTHING",
    "INSERT INTO collaboration_authoritative_history(project_id, stream_epoch, server_revision, entry_json) VALUES(?1, ?2, ?3, ?4) ON CONFLICT(project_id, stream_epoch, server_revision) DO NOTHING",
    "INSERT INTO collaboration_recovery_envelope(project_id, envelope_json) VALUES(?1, ?2) ON CONFLICT(project_id) DO NOTHING",
    "INSERT INTO collaboration_recovery_archive(archive_id, project_id, prior_epoch, prior_cursor, reason, archive_json, created_at_iso) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT(archive_id) DO NOTHING",
];

/// Recovery sidecar keys the runtime lets SQLite generate: inserts omit these
/// columns, so the schema must keep true rowid-alias `INTEGER PRIMARY KEY`
/// semantics. `ON CONFLICT` alone also prepares against `UNIQUE`, `INT
/// PRIMARY KEY`, `INTEGER PRIMARY KEY DESC`, and `WITHOUT ROWID`, all of which
/// would store `NULL` or fail the runtime insert.
const GENERATED_INTEGER_PRIMARY_KEYS: [(&str, &str); 2] = [
    ("collaboration_quarantine_metadata", "recovery_id"),
    ("collaboration_recovery_archive", "archive_id"),
];

/// Requires `column` to be `table`'s only primary key, declared `INTEGER`, on a
/// rowid table. SQLite builds a `pk` autoindex for every non-alias primary key
/// (`WITHOUT ROWID`, `PRIMARY KEY DESC`, `INT PRIMARY KEY`, composite keys), so
/// its absence is what identifies a generated rowid alias.
fn verify_generated_integer_primary_key(conn: &Connection, table: &str, column: &str) -> Result<(), RepositoryError> {
    fn fail<E>(_: E) -> RepositoryError { RepositoryError::IntegrityFailed }
    let pk_columns = {
        let mut statement = conn.prepare(&format!("PRAGMA table_info({table})")).map_err(fail)?;
        let rows = statement.query_map([], |row| Ok((row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, i64>(5)?))).map_err(fail)?;
        let mut pk = Vec::new();
        for row in rows { let (name, declared, position) = row.map_err(fail)?; if position > 0 { pk.push((name, declared)); } }
        pk
    };
    if pk_columns.len() != 1 || pk_columns[0].0 != column || !pk_columns[0].1.eq_ignore_ascii_case("INTEGER") {
        return Err(RepositoryError::IntegrityFailed);
    }
    let mut statement = conn.prepare(&format!("PRAGMA index_list({table})")).map_err(fail)?;
    let origins = statement.query_map([], |row| row.get::<_, String>(3)).map_err(fail)?;
    for origin in origins { if origin.map_err(fail)? == "pk" { return Err(RepositoryError::IntegrityFailed); } }
    Ok(())
}

/// Verifies a disposable restore-candidate copy; returns `(original_schema_version, project_count)`.
pub fn verify_candidate_database(candidate_path: &Path) -> Result<(i64, u64), RepositoryError> {
    fn fail<E>(_: E) -> RepositoryError { RepositoryError::IntegrityFailed }
    let original_schema_version = {
        let conn = Connection::open_with_flags(candidate_path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(fail)?;
        let application_id: i64 = conn.query_row("PRAGMA application_id", [], |row| row.get(0)).map_err(fail)?;
        if application_id != PMAPP_APPLICATION_ID { return Err(RepositoryError::InvalidRequest); }
        let schema_version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).map_err(fail)?;
        let integrity: String = conn.query_row("PRAGMA integrity_check", [], |row| row.get(0)).map_err(fail)?;
        let violations = conn.prepare("PRAGMA foreign_key_check").map_err(fail)?.query_map([], |_| Ok(())).map_err(fail)?.count();
        if schema_version <= 0 || schema_version > CURRENT_SCHEMA_VERSION || integrity != "ok" || violations > 0 { return Err(RepositoryError::IntegrityFailed); }
        schema_version
    };
    let mut conn_slot: Option<Connection> = None;
    open_connection(&mut conn_slot, &candidate_path.to_path_buf(), false).map_err(fail)?;
    let conn = conn_slot.take().ok_or(RepositoryError::IntegrityFailed)?;
    query_projects(&conn).map_err(fail)?;
    for probe in REQUIRED_SCHEMA_PROBES { conn.prepare(probe).map_err(fail)?; }
    for (table, column) in GENERATED_INTEGER_PRIMARY_KEYS { verify_generated_integer_primary_key(&conn, table, column)?; }
    let projects: i64 = conn.query_row("SELECT COUNT(1) FROM projects", [], |row| row.get(0)).map_err(fail)?;
    drop(conn); // release before the caller removes the copy (Windows)
    Ok((original_schema_version, u64::try_from(projects).map_err(fail)?))
}

// ── Read queries (raw row surfaces) ────────────────────────────────────────

/// Lists the projects in the ACTIVE workspace (Epic 17).
///
/// If the pointer cannot be resolved at all — only reachable on a store that
/// somehow has no workspaces despite ensure_default_workspace running at open
/// — this falls back to listing every project rather than returning an empty
/// list. Showing everything is a recoverable oddity; showing nothing looks
/// exactly like data loss.
fn query_projects(conn: &Connection) -> Result<Vec<ProjectRow>, RepositoryError> {
    let active = workspace::read_active_workspace_id(conn)?;

    let mut stmt = match &active {
        Some(_) => conn
            .prepare("SELECT id, name, revision FROM projects WHERE workspace_id = ?1 ORDER BY name ASC")
            .map_err(|_| RepositoryError::Internal)?,
        None => conn
            .prepare("SELECT id, name, revision FROM projects ORDER BY name ASC")
            .map_err(|_| RepositoryError::Internal)?,
    };

    let map_row = |r: &rusqlite::Row<'_>| {
        Ok(ProjectRow {
            id: r.get(0)?,
            name: r.get(1)?,
            revision: r.get(2)?,
        })
    };
    let rows = match &active {
        Some(id) => stmt
            .query_map([id], map_row)
            .map_err(|_| RepositoryError::Internal)?,
        None => stmt
            .query_map([], map_row)
            .map_err(|_| RepositoryError::Internal)?,
    };
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|_| RepositoryError::Internal)?);
    }
    Ok(out)
}

/// Parse one forecast-plan JSON cell. A failure yields the browser's marker
/// text (`FORECAST_PLAN_CORRUPT: <column>`, see `ForecastPlanCorruptError`)
/// instead of a default value, so a damaged or mis-keyed cell can never be
/// read as an empty scope, roster or assignment map.
fn parse_plan_cell<T: serde::de::DeserializeOwned + Default>(json: Option<&str>, column: &str) -> Result<T, String> {
    match json {
        None => Ok(T::default()),
        Some(s) => serde_json::from_str(s).map_err(|_| format!("FORECAST_PLAN_CORRUPT: {column}")),
    }
}

pub fn query_project_snapshot(conn: &Connection, project_id: &str) -> Result<ProjectSnapshotRows, RepositoryError> {
    let project: Option<(String, i64)> = conn
        .query_row(
            "SELECT name, revision FROM projects WHERE id = ?1",
            [project_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|_| RepositoryError::Internal)?;
    let (project_name, revision) = project.unwrap_or_else(|| (String::new(), 0));

    let mut nodes = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT id, parent_id, title, body_text, position, node_type, start_date, end_date,
                        duration_days, schedule_source_mode, completed, effort_points, effort_points_done,
                        strategic_weight, phase_id,
                        delivery_status
                 FROM nodes WHERE project_id = ?1 ORDER BY position ASC",
            )
            .map_err(|_| RepositoryError::Internal)?;
        let rows = stmt
            .query_map([project_id], |r| {
                Ok(NodeRow {
                    id: r.get(0)?,
                    parent_id: r.get(1)?,
                    title: r.get(2)?,
                    body_text: r.get(3)?,
                    position: r.get(4)?,
                    node_type: r.get(5)?,
                    start_date: r.get(6)?,
                    end_date: r.get(7)?,
                    duration_days: r.get(8)?,
                    schedule_source_mode: r.get(9)?,
                    completed: r.get::<_, i64>(10)? != 0,
                    effort_points: r.get(11)?,
                    effort_points_done: r.get(12)?,
                    strategic_weight: r.get(13)?,
                    phase_id: r.get(14)?,
                    delivery_status: r.get(15)?,
                })
            })
            .map_err(|_| RepositoryError::Internal)?;
        for row in rows {
            nodes.push(row.map_err(|_| RepositoryError::Internal)?);
        }
    }

    let mut phases = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT id, project_id, name, position FROM phases WHERE project_id = ?1 ORDER BY position ASC")
            .map_err(|_| RepositoryError::Internal)?;
        let rows = stmt
            .query_map([project_id], |r| {
                Ok(PhaseRow {
                    id: r.get(0)?,
                    project_id: r.get(1)?,
                    name: r.get(2)?,
                    position: r.get(3)?,
                })
            })
            .map_err(|_| RepositoryError::Internal)?;
        for row in rows {
            phases.push(row.map_err(|_| RepositoryError::Internal)?);
        }
    }

    let mut unlock_edges = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT id, project_id, source_node_id, target_node_id FROM unlock_edges WHERE project_id = ?1")
            .map_err(|_| RepositoryError::Internal)?;
        let rows = stmt
            .query_map([project_id], |r| {
                Ok(UnlockEdgeRow {
                    id: r.get(0)?,
                    project_id: r.get(1)?,
                    source_node_id: r.get(2)?,
                    target_node_id: r.get(3)?,
                })
            })
            .map_err(|_| RepositoryError::Internal)?;
        for row in rows {
            unlock_edges.push(row.map_err(|_| RepositoryError::Internal)?);
        }
    }

    let mut custom_fields = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT node_id, field_key, field_value FROM node_custom_fields WHERE project_id = ?1")
            .map_err(|_| RepositoryError::Internal)?;
        let rows = stmt
            .query_map([project_id], |r| {
                Ok(CustomFieldRow {
                    node_id: r.get(0)?,
                    field_key: r.get(1)?,
                    field_value: r.get(2)?,
                })
            })
            .map_err(|_| RepositoryError::Internal)?;
        for row in rows {
            custom_fields.push(row.map_err(|_| RepositoryError::Internal)?);
        }
    }

    let mut type_template_fields = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT node_type, field_key, field_label, position FROM type_template_fields WHERE project_id = ?1 ORDER BY position ASC")
            .map_err(|_| RepositoryError::Internal)?;
        let rows = stmt
            .query_map([project_id], |r| {
                Ok(TypeTemplateFieldRow {
                    node_type: r.get(0)?,
                    field_key: r.get(1)?,
                    field_label: r.get(2)?,
                    position: r.get(3)?,
                })
            })
            .map_err(|_| RepositoryError::Internal)?;
        for row in rows {
            type_template_fields.push(row.map_err(|_| RepositoryError::Internal)?);
        }
    }

    let mut dismissals = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT project_id, finding_id, finding_kind, target_id, fingerprint, dismissed_at FROM finding_dismissals WHERE project_id = ?1")
            .map_err(|_| RepositoryError::Internal)?;
        let rows = stmt
            .query_map([project_id], |r| {
                Ok(DismissalRow {
                    project_id: r.get(0)?,
                    finding_id: r.get(1)?,
                    finding_kind: r.get(2)?,
                    target_id: r.get(3)?,
                    fingerprint: r.get(4)?,
                    dismissed_at: r.get(5)?,
                })
            })
            .map_err(|_| RepositoryError::Internal)?;
        for row in rows {
            dismissals.push(row.map_err(|_| RepositoryError::Internal)?);
        }
    }

    let mut affected_reasons = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT id, project_id, affected_node_id, causal_node_id, causal_node_title, delta_days,
                        causal_date_summary, created_at, acknowledged_at
                 FROM affected_reasons WHERE project_id = ?1 ORDER BY created_at DESC",
            )
            .map_err(|_| RepositoryError::Internal)?;
        let rows = stmt
            .query_map([project_id], |r| {
                Ok(AffectedReasonRow {
                    id: r.get(0)?,
                    project_id: r.get(1)?,
                    affected_node_id: r.get(2)?,
                    causal_node_id: r.get(3)?,
                    causal_node_title: r.get(4)?,
                    delta_days: r.get(5)?,
                    causal_date_summary: r.get(6)?,
                    created_at: r.get(7)?,
                    acknowledged_at: r.get(8)?,
                })
            })
            .map_err(|_| RepositoryError::Internal)?;
        for row in rows {
            affected_reasons.push(row.map_err(|_| RepositoryError::Internal)?);
        }
    }

    let mut open_questions = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT id, project_id, node_id, question_text, status, decision_text, position, resolved_at_iso, created_at_iso
                 FROM node_open_questions WHERE project_id = ?1 ORDER BY position ASC",
            )
            .map_err(|_| RepositoryError::Internal)?;
        let rows = stmt
            .query_map([project_id], |r| {
                Ok(NodeOpenQuestionRow {
                    id: r.get(0)?,
                    project_id: r.get(1)?,
                    node_id: r.get(2)?,
                    question_text: r.get(3)?,
                    status: r.get(4)?,
                    decision_text: r.get(5)?,
                    position: r.get(6)?,
                    resolved_at_iso: r.get(7)?,
                    created_at_iso: r.get(8)?,
                })
            })
            .map_err(|_| RepositoryError::Internal)?;
        for row in rows {
            open_questions.push(row.map_err(|_| RepositoryError::Internal)?);
        }
    }

    // Epic 18, Story 18.2: the optional project-owned forecast plan. Its
    // scope, group, blocker and staffing columns are JSON TEXT. A corrupt
    // cell is never read as an empty plan or an empty roster: the plan is
    // omitted and `forecast_plan_error` names the column, exactly as the
    // browser's `queryAnalysisSnapshot` does, so the outline and coherence
    // analysis stay available while the forecast reports the damage.
    let mut forecast_plan_error: Option<String> = None;
    let forecast_plan: Option<ForecastPlanRow> = {
        let raw: Option<(
            Option<String>,
            Option<String>,
            Option<String>,
            Option<i64>,
            Option<i64>,
            Option<String>,
            Option<i64>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        )> = conn
            .query_row(
                "SELECT selected_feature_ids, parallel_groups, blocked_feature_ids, points_per_sprint,
                        sprint_length_days, cadence, start_sprint_ordinal, start_date, policy_version, planning_level, roster, assignments, sprint_plan
                 FROM forecast_plans WHERE project_id = ?1",
                [project_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?, r.get(11)?, r.get(12)?)),
            )
            .optional()
            .map_err(|_| RepositoryError::Internal)?;
        match raw {
            None => None,
            Some((ids_json, groups_json, blocked_json, pps, sld, cadence, sso, sd, policy, level, roster_json, assignments_json, sprint_json)) => {
                // Story 21.7 AC 6: a missing/unparseable planning_level
                // normalizes to "Feature" without panicking or interrupting
                // background coherence analysis.
                let level_str = level.unwrap_or_else(|| "Feature".to_string());
                let planning_level = if level_str == "Theme" || level_str == "Component" || level_str == "Feature" {
                    level_str
                } else {
                    "Feature".to_string()
                };
                let parsed = (|| -> Result<ForecastPlanRow, String> {
                    Ok(ForecastPlanRow {
                        selected_feature_ids: parse_plan_cell(ids_json.as_deref(), "selected_feature_ids")?,
                        parallel_groups: parse_plan_cell(groups_json.as_deref(), "parallel_groups")?,
                        blocked_feature_ids: parse_plan_cell(blocked_json.as_deref(), "blocked_feature_ids")?,
                        points_per_sprint: pps,
                        sprint_length_days: sld,
                        cadence: cadence.unwrap_or_else(|| "fixed-contiguous".to_string()),
                        start_sprint_ordinal: sso,
                        start_date: sd,
                        policy_version: policy.unwrap_or_else(|| "shared-capacity-v1".to_string()),
                        planning_level,
                        roster: parse_plan_cell(roster_json.as_deref(), "roster")?,
                        assignments: parse_plan_cell(assignments_json.as_deref(), "assignments")?,
                        sprint_plan: {
                            let value: serde_json::Value = match sprint_json.as_deref() {
                                None => serde_json::Value::Null,
                                Some(text) => serde_json::from_str(text)
                                    .map_err(|_| "FORECAST_PLAN_CORRUPT: sprint_plan".to_string())?,
                            };
                            crate::db::handler::canonical_sprint_plan(&value)
                                .ok_or_else(|| "FORECAST_PLAN_CORRUPT: sprint_plan".to_string())?
                        },
                    })
                })();
                match parsed {
                    Ok(plan) => Some(plan),
                    Err(marker) => {
                        forecast_plan_error = Some(marker);
                        None
                    }
                }
            }
        }
    };

    // Epic 20, Story 20.4: saved historical scenarios, reproduced verbatim.
    let forecast_scenarios: Vec<serde_json::Value> = {
        let mut stmt = conn
            .prepare(
                "SELECT scenario_id, project_id, label, baseline_revision, baseline_fingerprint,
                        policy_version, created_at_iso, baseline_json, patch_json
                 FROM forecast_scenarios WHERE project_id = ?1 ORDER BY created_at_iso, scenario_id",
            )
            .map_err(|_| RepositoryError::Internal)?;
        let rows = stmt
            .query_map([project_id], |r| {
                let baseline: serde_json::Value =
                    serde_json::from_str(&r.get::<_, String>(7)?).unwrap_or(serde_json::Value::Null);
                let patch: serde_json::Value =
                    serde_json::from_str(&r.get::<_, String>(8)?).unwrap_or(serde_json::Value::Null);
                Ok(serde_json::json!({
                    "scenarioId": r.get::<_, String>(0)?,
                    "projectId": r.get::<_, String>(1)?,
                    "label": r.get::<_, String>(2)?,
                    "baselineRevision": r.get::<_, i64>(3)?,
                    "baselineFingerprint": r.get::<_, String>(4)?,
                    "policyVersion": r.get::<_, String>(5)?,
                    "createdAtISO": r.get::<_, String>(6)?,
                    "baseline": baseline,
                    "patch": patch,
                }))
            })
            .map_err(|_| RepositoryError::Internal)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|_| RepositoryError::Internal)?);
        }
        out
    };

    Ok(ProjectSnapshotRows {
        project_id: project_id.to_string(),
        project_name,
        revision,
        nodes,
        phases,
        unlock_edges,
        custom_fields,
        type_template_fields,
        dismissals,
        affected_reasons,
        open_questions,
        forecast_plan,
        forecast_plan_error,
        forecast_scenarios,
    })
}

fn query_view_state(conn: &Connection, project_id: &str, view_id: &str) -> Result<Option<ViewStateRow>, RepositoryError> {
    conn.query_row(
        "SELECT project_id, view_id, view_state_revision, collapsed_node_ids, zoom_root_id,
                scroll_top, focused_theme_id, date_window_start, date_window_end, granularity,
                pan_x, pan_y, scale, nav_collapsed
         FROM view_state WHERE project_id = ?1 AND view_id = ?2",
        rusqlite::params![project_id, view_id],
        |r| {
            Ok(ViewStateRow {
                project_id: r.get(0)?,
                view_id: r.get(1)?,
                view_state_revision: r.get(2)?,
                collapsed_node_ids: r.get(3)?,
                zoom_root_id: r.get(4)?,
                scroll_top: r.get(5)?,
                focused_theme_id: r.get(6)?,
                date_window_start: r.get(7)?,
                date_window_end: r.get(8)?,
                granularity: r.get(9)?,
                pan_x: r.get(10)?,
                pan_y: r.get(11)?,
                scale: r.get(12)?,
                nav_collapsed: r.get(13)?,
            })
        },
    )
    .optional()
    .map_err(|_| RepositoryError::Internal)
}

fn upsert_view_state(
    conn: &Connection,
    project_id: &str,
    view_id: &str,
    row: &ViewStateRow,
) -> Result<(), RepositoryError> {
    conn.execute(
        "INSERT INTO view_state(
            project_id, view_id, view_state_revision, collapsed_node_ids, zoom_root_id,
            scroll_top, focused_theme_id, date_window_start, date_window_end, granularity,
            pan_x, pan_y, scale, nav_collapsed
         ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
         ON CONFLICT(project_id, view_id) DO UPDATE SET
            view_state_revision = excluded.view_state_revision,
            collapsed_node_ids  = excluded.collapsed_node_ids,
            zoom_root_id        = excluded.zoom_root_id,
            scroll_top          = excluded.scroll_top,
            focused_theme_id    = excluded.focused_theme_id,
            date_window_start   = excluded.date_window_start,
            date_window_end     = excluded.date_window_end,
            granularity         = excluded.granularity,
            pan_x               = excluded.pan_x,
            pan_y               = excluded.pan_y,
            scale               = excluded.scale,
            nav_collapsed       = excluded.nav_collapsed",
        rusqlite::params![
            project_id,
            view_id,
            row.view_state_revision,
            row.collapsed_node_ids,
            row.zoom_root_id,
            row.scroll_top,
            row.focused_theme_id,
            row.date_window_start,
            row.date_window_end,
            row.granularity,
            row.pan_x,
            row.pan_y,
            row.scale,
            row.nav_collapsed
        ],
    )
    .map_err(|_| RepositoryError::Internal)?;
    Ok(())
}

/// Atomically batch-imports a validated portable snapshot (E13 Task 4).
/// One transaction: project, phases, nodes in containment-safe order,
/// custom/template fields, unlock edges, dismissals, affected reasons.
/// Rejects duplicate project identity; any failure rolls back completely.
/// Returns the typed outcome matching the TS contract.
pub fn batch_import_portable(conn:&mut Connection,snapshot:&PortableImportSnapshot)->Result<serde_json::Value,RepositoryError>{batch_import_portable_with_state(conn,snapshot,None)}
pub fn batch_import_portable_with_state(conn:&mut Connection,snapshot:&PortableImportSnapshot,local_file_state_json:Option<&str>)->Result<serde_json::Value,RepositoryError>{
    use rusqlite::TransactionBehavior;
    if local_file_state_json.is_some() {super::local_file::validate_snapshot(&serde_json::to_value(snapshot).map_err(|_|RepositoryError::InvalidRequest)?)?;}

    // Duplicate project identity is rejected without mutation.
    let existing: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM projects WHERE id = ?1",
            [&snapshot.project_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|_| RepositoryError::Internal)?;
    if existing.is_some() {
        return Ok(serde_json::json!({
            "ok": false,
            "code": "DUPLICATE_PROJECT_ID",
            "cause": snapshot.project_id,
        }));
    }

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| RepositoryError::Internal)?;

    let insert = |sql: &str, params: &[&dyn rusqlite::ToSql]| -> Result<(), RepositoryError> {
        tx.execute(sql, params).map(|_| ()).map_err(|_| RepositoryError::Internal)
    };

    // An imported project joins the active workspace, like CreateProject: the
    // shelf and overview list only that workspace, so a NULL workspace_id left
    // a successful import invisible.
    let workspace_id = crate::db::workspace::read_active_workspace_id(&tx)?;
    insert(
        "INSERT INTO projects(id, name, revision, workspace_id) VALUES(?1, ?2, 1, ?3)",
        &[&snapshot.project_id, &snapshot.project_name, &workspace_id],
    )?;

    for phase in &snapshot.phases {
        let position: i64 = phase.position.parse().unwrap_or(0);
        insert(
            "INSERT INTO phases(id, project_id, name, position) VALUES(?1, ?2, ?3, ?4)",
            &[&phase.id, &snapshot.project_id, &phase.name, &position],
        )?;
    }

    // Nodes in containment-safe order: parents before children (the validator
    // guarantees acyclicity; the webview sends pre-order rows).
    for node in &snapshot.nodes {
        let position: i64 = node.position.parse().unwrap_or(0);
        insert(
            "INSERT INTO nodes(
                id, project_id, parent_id, title, body_text, position, node_type, start_date, end_date,
                duration_days, schedule_source_mode, completed, effort_points, effort_points_done,
                strategic_weight, phase_id,
                delivery_status
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
            &[
                &node.id,
                &snapshot.project_id,
                &node.parent_id,
                &node.title,
                &node.body_text,
                &position,
                &node.node_type,
                &node.start_date,
                &node.end_date,
                &node.duration_days,
                &node.schedule_source_mode,
                &(if node.completed { 1 } else { 0 }),
                &node.effort_points,
                &node.effort_points_done,
                &node.strategic_weight,
                &node.phase_id,
                &node.delivery_status,
            ],
        )?;
    }

    for field in &snapshot.node_custom_fields {
        insert(
            "INSERT INTO node_custom_fields(project_id, node_id, field_key, field_value) VALUES(?1, ?2, ?3, ?4)",
            &[&snapshot.project_id, &field.node_id, &field.field_key, &field.field_value],
        )?;
    }

    for template in &snapshot.type_template_fields {
        insert(
            "INSERT INTO type_template_fields(project_id, node_type, field_key, field_label, position) VALUES(?1, ?2, ?3, ?4, ?5)",
            &[&snapshot.project_id, &template.node_type, &template.field_key, &template.field_label, &template.position],
        )?;
    }

    for edge in &snapshot.unlock_edges {
        insert(
            "INSERT INTO unlock_edges(id, project_id, source_node_id, target_node_id) VALUES(?1, ?2, ?3, ?4)",
            &[&edge.id, &snapshot.project_id, &edge.source_node_id, &edge.target_node_id],
        )?;
    }

    for dismissal in &snapshot.finding_dismissals {
        insert(
            "INSERT INTO finding_dismissals(project_id, finding_id, finding_kind, target_id, fingerprint, dismissed_at) VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
            &[
                &snapshot.project_id,
                &dismissal.finding_id,
                &dismissal.finding_kind,
                &dismissal.target_id,
                &dismissal.fingerprint,
                &dismissal.dismissed_at,
            ],
        )?;
    }

    for reason in &snapshot.affected_reasons {
        insert(
            "INSERT INTO affected_reasons(
                id, project_id, affected_node_id, causal_node_id, causal_node_title, delta_days,
                causal_date_summary, created_at, acknowledged_at
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            &[
                &reason.id,
                &snapshot.project_id,
                &reason.affected_node_id,
                &reason.causal_node_id,
                &reason.causal_node_title,
                &reason.delta_days,
                &reason.causal_date_summary,
                &reason.created_at,
                &reason.acknowledged_at,
            ],
        )?;
    }

    for question in &snapshot.open_questions {
        let position: i64 = question.position.parse().unwrap_or(0);
        insert(
            "INSERT INTO node_open_questions(
                id, project_id, node_id, question_text, status, decision_text, position, resolved_at_iso, created_at_iso
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            &[
                &question.id,
                &snapshot.project_id,
                &question.node_id,
                &question.question_text,
                &question.status,
                &question.decision_text,
                &position,
                &question.resolved_at_iso,
                &question.created_at_iso,
            ],
        )?;
    }

    // Epic 18, Story 18.2: the optional forecast plan, inside the same import
    // transaction. Scope/groups are stored as JSON TEXT, matching the browser
    // `writeForecastPlan` shape.
    if let Some(plan) = &snapshot.forecast_plan {
        let ids_json =
            serde_json::to_string(&plan.selected_feature_ids).map_err(|_| RepositoryError::Internal)?;
        let groups_json =
            serde_json::to_string(&plan.parallel_groups).map_err(|_| RepositoryError::Internal)?;
        let blocked_json =
            serde_json::to_string(&plan.blocked_feature_ids).map_err(|_| RepositoryError::Internal)?;
        // Story 21.7 AC 7: the portable-import INSERT carries planning_level.
        // A v5 file has no level yet — normalize to the default (Story 21.8
        // will persist it in the v6 envelope).
        let planning_level = if plan.planning_level == "Theme" || plan.planning_level == "Component" || plan.planning_level == "Feature" {
            plan.planning_level.clone()
        } else {
            "Feature".to_string()
        };
        let roster_json =
            serde_json::to_string(&plan.roster).unwrap_or_else(|_| "[]".to_string());
        let assignments_json =
            serde_json::to_string(&plan.assignments).unwrap_or_else(|_| "{}".to_string());
        let sprint_plan_json = crate::db::handler::canonical_sprint_plan(&plan.sprint_plan)
            .ok_or(RepositoryError::Internal)?
            .to_string();
        insert(
            "INSERT INTO forecast_plans(
                project_id, selected_feature_ids, parallel_groups, blocked_feature_ids, points_per_sprint,
                sprint_length_days, cadence, start_sprint_ordinal, start_date, policy_version, planning_level, roster, assignments,
                sprint_plan
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            &[
                &snapshot.project_id,
                &ids_json,
                &groups_json,
                &blocked_json,
                &plan.points_per_sprint,
                &plan.sprint_length_days,
                &plan.cadence,
                &plan.start_sprint_ordinal,
                &plan.start_date,
                &plan.policy_version,
                &planning_level,
                &roster_json,
                &assignments_json,
                &sprint_plan_json,
            ],
        )?;
    }

    // Epic 20, Story 20.4: saved scenarios, inside the same import transaction.
    for scenario in &snapshot.forecast_scenarios {
        let baseline_json = serde_json::to_string(scenario.get("baseline").unwrap_or(&serde_json::Value::Null))
            .map_err(|_| RepositoryError::Internal)?;
        let patch_json = serde_json::to_string(scenario.get("patch").unwrap_or(&serde_json::Value::Null))
            .map_err(|_| RepositoryError::Internal)?;
        let scenario_id = scenario.get("scenarioId").and_then(|v| v.as_str()).unwrap_or_default().to_string();
        let label = scenario.get("label").and_then(|v| v.as_str()).unwrap_or_default().to_string();
        let baseline_revision = scenario.get("baselineRevision").and_then(|v| v.as_i64()).unwrap_or(0);
        let fingerprint = scenario.get("baselineFingerprint").and_then(|v| v.as_str()).unwrap_or_default().to_string();
        let policy = scenario.get("policyVersion").and_then(|v| v.as_str()).unwrap_or("shared-capacity-v1").to_string();
        let created = scenario.get("createdAtISO").and_then(|v| v.as_str()).unwrap_or_default().to_string();
        insert(
            "INSERT INTO forecast_scenarios(scenario_id, project_id, label, baseline_revision, baseline_fingerprint, policy_version, created_at_iso, baseline_json, patch_json)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            &[
                &scenario_id,
                &snapshot.project_id,
                &label,
                &baseline_revision,
                &fingerprint,
                &policy,
                &created,
                &baseline_json,
                &patch_json,
            ],
        )?;
    }

    if let Some(raw)=local_file_state_json { super::local_file::validate_state(raw,&snapshot.project_id)?;tx.execute("INSERT INTO local_file_state(project_id,state_json) VALUES(?1,?2)",rusqlite::params![snapshot.project_id,raw]).map_err(|_|RepositoryError::Internal)?;}
    tx.commit().map_err(|_| RepositoryError::Internal)?;
    Ok(serde_json::json!({
        "ok": true,
        "projectId": snapshot.project_id,
        "revision": 1,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn portable_snapshot_fixture() -> PortableImportSnapshot {
        PortableImportSnapshot {
            project_id: "018f3a80-0000-7000-8000-000000000001".to_string(),
            project_name: "Test Project".to_string(),
            project_revision: 1,
            phases: vec![PortablePhaseDto {
                id: "018f3a80-0000-7000-8000-000000000010".to_string(),
                name: "Alpha".to_string(),
                position: "1".to_string(),
            }],
            nodes: vec![
                PortableNodeDto {
                    id: "018f3a80-0000-7000-8000-000000000020".to_string(),
                    parent_id: None,
                    title: "Vision".to_string(),
                    body_text: None,
                    position: "4294967296".to_string(),
                    node_type: Some("Vision".to_string()),
                    start_date: None,
                    end_date: None,
                    duration_days: None,
                    schedule_source_mode: None,
                    completed: false,
                    effort_points: None,
                    effort_points_done: None,
                    strategic_weight: None,
                    phase_id: None,
                    delivery_status: None,
                },
                PortableNodeDto {
                    id: "018f3a80-0000-7000-8000-000000000021".to_string(),
                    parent_id: Some("018f3a80-0000-7000-8000-000000000020".to_string()),
                    title: "Theme".to_string(),
                    body_text: None,
                    position: "8589934592".to_string(),
                    node_type: Some("Theme".to_string()),
                    start_date: Some("2026-01-01".to_string()),
                    end_date: Some("2026-06-30".to_string()),
                    duration_days: Some(180),
                    schedule_source_mode: Some("start_end".to_string()),
                    completed: false,
                    effort_points: Some(5),
                    effort_points_done: None,
                    strategic_weight: Some(3),
                    phase_id: Some("018f3a80-0000-7000-8000-000000000010".to_string()),
                    delivery_status: Some("in_progress".to_string()),
                },
            ],
            node_custom_fields: vec![PortableCustomFieldDto {
                node_id: "018f3a80-0000-7000-8000-000000000021".to_string(),
                field_key: "owner".to_string(),
                field_value: Some("Alex".to_string()),
            }],
            type_template_fields: vec![PortableTypeTemplateDto {
                node_type: "Theme".to_string(),
                field_key: "owner".to_string(),
                field_label: "Owner".to_string(),
                position: 1,
            }],
            unlock_edges: vec![PortableUnlockEdgeDto {
                id: "018f3a80-0000-7000-8000-000000000030".to_string(),
                source_node_id: "018f3a80-0000-7000-8000-000000000020".to_string(),
                target_node_id: "018f3a80-0000-7000-8000-000000000021".to_string(),
            }],
            finding_dismissals: vec![PortableDismissalDto {
                finding_id: "018f3a80-0000-7000-8000-000000000040".to_string(),
                finding_kind: "OrphanedFeature".to_string(),
                target_id: "018f3a80-0000-7000-8000-000000000021".to_string(),
                fingerprint: "fp".to_string(),
                dismissed_at: "2026-08-01T00:00:00.000Z".to_string(),
            }],
            affected_reasons: vec![PortableAffectedReasonDto {
                id: "018f3a80-0000-7000-8000-000000000050".to_string(),
                affected_node_id: "018f3a80-0000-7000-8000-000000000021".to_string(),
                causal_node_id: "018f3a80-0000-7000-8000-000000000020".to_string(),
                causal_node_title: "Vision".to_string(),
                delta_days: 7,
                causal_date_summary: "date changed".to_string(),
                created_at: "2026-08-01T00:00:00.000Z".to_string(),
                acknowledged_at: None,
            }],
            open_questions: vec![PortableNodeOpenQuestionDto {
                id: "018f3a80-0000-7000-8000-000000000060".to_string(),
                node_id: "018f3a80-0000-7000-8000-000000000021".to_string(),
                question_text: "Should we ship v1 without sync?".to_string(),
                status: "OPEN".to_string(),
                decision_text: None,
                position: "1".to_string(),
                resolved_at_iso: None,
                created_at_iso: "2026-08-01T00:00:00.000Z".to_string(),
            }],
            forecast_plan: Some(ForecastPlanRow {
                selected_feature_ids: vec!["018f3a80-0000-7000-8000-000000000021".to_string()],
                parallel_groups: vec![],
                blocked_feature_ids: vec![],
                points_per_sprint: Some(10),
                sprint_length_days: Some(14),
                cadence: "fixed-contiguous".to_string(),
                start_sprint_ordinal: Some(12),
                start_date: Some("2026-09-07".to_string()),
                policy_version: "shared-capacity-v1".to_string(),
                planning_level: "Feature".to_string(),
                roster: vec![],
                assignments: std::collections::HashMap::new(),
                sprint_plan: serde_json::Value::Null,
            }),
            forecast_scenarios: vec![],
        }
    }

    // ── Candidate archive schema probes (FP-7f91860f) ───────────────────────

    /// A disposable candidate file stamped like a real `.pmapp` archive.
    fn candidate_database(dir: &Path, tag: &str) -> Connection {
        let path = dir.join(format!("candidate-{tag}.sqlite"));
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        handler::initialize_schema(&conn).unwrap();
        crate::db::workspace::ensure_default_workspace(&conn).unwrap();
        conn.execute(
            "INSERT INTO projects(id, name, revision) VALUES('018f3a80-0000-7000-8000-0000000000c1', 'Restored', 1)",
            [],
        ).unwrap();
        conn.pragma_update(None, "application_id", PMAPP_APPLICATION_ID).unwrap();
        conn.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION).unwrap();
        conn
    }

    /// Rebuilds `table` from `ddl` (a full `CREATE TABLE`), proving the probe
    /// rejects an archive that kept every column but lost a runtime upsert key.
    fn rebuild_table(conn: &Connection, table: &str, ddl: &str) {
        conn.execute_batch(&format!("ALTER TABLE {table} RENAME TO {table}_old; {ddl}")).unwrap();
        conn.execute_batch(&format!("DROP TABLE {table}_old;")).unwrap();
    }

    /// Rebuilds `table` from `ddl` (the `CREATE TABLE` plus any indexes it
    /// needs) without letting SQLite rewrite other tables' foreign-key text
    /// (`legacy_alter_table`), so a fixture loses exactly the constraint under
    /// test and nothing else. Named indexes of the outgoing copy are dropped
    /// first so `ddl` can recreate them.
    fn rebuild_table_keep_references(conn: &Connection, table: &str, ddl: &str) {
        conn.execute_batch("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;").unwrap();
        conn.execute_batch(&format!("ALTER TABLE {table} RENAME TO {table}_old;")).unwrap();
        let indexes = {
            let mut statement = conn.prepare(&format!("PRAGMA index_list({table}_old)")).unwrap();
            let names = statement
                .query_map([], |row| row.get::<_, String>(1))
                .unwrap()
                .collect::<rusqlite::Result<Vec<String>>>()
                .unwrap();
            names
        };
        for name in indexes {
            if !name.starts_with("sqlite_autoindex") {
                conn.execute_batch(&format!("DROP INDEX IF EXISTS {name};")).unwrap();
            }
        }
        conn.execute_batch(ddl).unwrap();
        conn.execute_batch(&format!("DROP TABLE {table}_old; PRAGMA legacy_alter_table = OFF;")).unwrap();
    }

    /// Proves SQLite's own preliminary checks still pass on a mutated candidate,
    /// so it is the schema probes (not `integrity_check` / `foreign_key_check`)
    /// that reject each fixture.
    fn assert_preliminary_pragmas_ok(conn: &Connection) {
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        let integrity: String = conn.query_row("PRAGMA integrity_check", [], |row| row.get(0)).unwrap();
        assert_eq!(integrity, "ok");
        let violations = conn
            .prepare("PRAGMA foreign_key_check")
            .unwrap()
            .query_map([], |_| Ok(()))
            .unwrap()
            .count();
        assert_eq!(violations, 0);
    }

    #[test]
    fn verify_candidate_database_rejects_missing_view_state_primary_key() {
        let dir = runtime_temp_dir("candidate-view-state-pk");
        let conn = candidate_database(&dir, "view-state-pk");
        rebuild_table(&conn, "view_state", r#"CREATE TABLE view_state(
            project_id            TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            view_id               TEXT NOT NULL,
            view_state_revision   INTEGER NOT NULL DEFAULT 0,
            collapsed_node_ids    TEXT NOT NULL DEFAULT '[]',
            zoom_root_id          TEXT,
            scroll_top            REAL NOT NULL DEFAULT 0.0,
            focused_theme_id      TEXT,
            date_window_start     TEXT,
            date_window_end       TEXT,
            granularity           TEXT,
            pan_x                 REAL NOT NULL DEFAULT 0.0,
            pan_y                 REAL NOT NULL DEFAULT 0.0,
            scale                 REAL NOT NULL DEFAULT 1.0,
            nav_collapsed         INTEGER NOT NULL DEFAULT 0
          )"#);
        drop(conn);
        let path = dir.join("candidate-view-state-pk.sqlite");
        assert_eq!(verify_candidate_database(&path), Err(RepositoryError::IntegrityFailed));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn verify_candidate_database_rejects_missing_upsert_keys_on_other_tables() {
        let dir = runtime_temp_dir("candidate-upsert-keys");
        let path = dir.join("candidate-upsert-keys.sqlite");
        // A healthy candidate passes every probe.
        drop(candidate_database(&dir, "upsert-keys"));
        assert_eq!(verify_candidate_database(&path), Ok((CURRENT_SCHEMA_VERSION, 1)));

        // `forecast_plans` keeps all columns but loses `PRIMARY KEY (project_id)`.
        let conn = Connection::open(&path).unwrap();
        rebuild_table(&conn, "forecast_plans", r#"CREATE TABLE forecast_plans(
            project_id           TEXT REFERENCES projects(id) ON DELETE CASCADE,
            selected_feature_ids TEXT    NOT NULL DEFAULT '[]',
            parallel_groups      TEXT    NOT NULL DEFAULT '[]',
            blocked_feature_ids  TEXT    NOT NULL DEFAULT '[]',
            points_per_sprint    INTEGER,
            sprint_length_days   INTEGER,
            cadence              TEXT    NOT NULL DEFAULT 'fixed-contiguous',
            start_sprint_ordinal INTEGER,
            start_date           TEXT,
            policy_version       TEXT    NOT NULL DEFAULT 'shared-capacity-v1',
            planning_level       TEXT    NOT NULL DEFAULT 'Feature',
            roster               TEXT    NOT NULL DEFAULT '[]',
            assignments          TEXT    NOT NULL DEFAULT '{}',
            sprint_plan          TEXT    NOT NULL DEFAULT '{}'
          )"#);
        drop(conn);
        assert_eq!(verify_candidate_database(&path), Err(RepositoryError::IntegrityFailed));

        // Fresh candidates that keep every column but lose the upsert key on
        // `node_custom_fields` or `app_settings` are refused too.
        for (tag, table, ddl) in [
            ("node-custom-fields-pk", "node_custom_fields", r#"CREATE TABLE node_custom_fields(
            project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            node_id     TEXT NOT NULL,
            field_key   TEXT NOT NULL,
            field_value TEXT
          )"#),
            ("app-settings-pk", "app_settings", r#"CREATE TABLE app_settings(
            key   TEXT,
            value TEXT NOT NULL
          )"#),
        ] {
            let conn = candidate_database(&dir, tag);
            rebuild_table(&conn, table, ddl);
            drop(conn);
            let candidate = dir.join(format!("candidate-{tag}.sqlite"));
            assert_eq!(verify_candidate_database(&candidate), Err(RepositoryError::IntegrityFailed), "{table}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A current-version archive may skip migrations on open, so the local-file
    /// tables `handler::initialize_schema` installs still have to be probed here.
    #[test]
    fn verify_candidate_database_rejects_missing_local_file_tables_and_keys() {
        let dir = runtime_temp_dir("candidate-local-file");
        // A healthy current-version candidate carries every local-file table.
        drop(candidate_database(&dir, "local-file"));
        assert_eq!(
            verify_candidate_database(&dir.join("candidate-local-file.sqlite")),
            Ok((CURRENT_SCHEMA_VERSION, 1))
        );

        // A dropped table is refused: local-file sharing would fail to upsert.
        let conn = candidate_database(&dir, "local-file-missing");
        conn.execute_batch("DROP TABLE local_file_state;").unwrap();
        drop(conn);
        assert_eq!(
            verify_candidate_database(&dir.join("candidate-local-file-missing.sqlite")),
            Err(RepositoryError::IntegrityFailed)
        );

        // Intact tables that lost their `ON CONFLICT` keys are refused too, so a
        // restore cannot install a store that cannot record local-file writes.
        for (tag, table, columns) in [
            ("state-pk", "local_file_state", "state_json TEXT NOT NULL"),
            ("recovery-pk", "local_file_recovery", "snapshot_json TEXT NOT NULL, state_json TEXT, applied_revision INTEGER NOT NULL"),
            ("receipt-pk", "local_file_receipt", "operation_id TEXT NOT NULL, payload_hash TEXT NOT NULL, revision INTEGER NOT NULL"),
        ] {
            let conn = candidate_database(&dir, tag);
            // Same columns, same foreign key, but no PRIMARY KEY for `ON CONFLICT`.
            conn.execute_batch(&format!(
                "DROP TABLE {table}; CREATE TABLE {table}(project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, {columns})"
            )).unwrap();
            drop(conn);
            assert_eq!(
                verify_candidate_database(&dir.join(format!("candidate-{tag}.sqlite"))),
                Err(RepositoryError::IntegrityFailed),
                "{table}"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Applies `mutate` to a fresh candidate, proves the mutation left SQLite's
    /// own preliminary checks green, then asserts `verify_candidate_database`
    /// refuses the copy — so it is the schema probes that reject the fixture.
    fn assert_candidate_rejected(dir: &Path, tag: &str, mutate: impl FnOnce(&Connection)) {
        let conn = candidate_database(dir, tag);
        mutate(&conn);
        assert_preliminary_pragmas_ok(&conn);
        drop(conn);
        assert_eq!(
            verify_candidate_database(&dir.join(format!("candidate-{tag}.sqlite"))),
            Err(RepositoryError::IntegrityFailed),
            "{tag}"
        );
    }

    /// Every product table's runtime conflict target, plus the secondary unique
    /// keys and the expression index the write statements rely on, must be
    /// present even when all columns are.
    #[test]
    fn verify_candidate_database_rejects_missing_product_primary_and_unique_keys() {
        let dir = runtime_temp_dir("candidate-product-keys");

        // Tables that keep every column but lose `PRIMARY KEY` altogether.
        for (tag, table, ddl) in [
            ("receipt-pk", "product_command_receipt", r#"CREATE TABLE product_command_receipt(
            command_id      TEXT    NOT NULL,
            project_id      TEXT    NOT NULL,
            command_type    TEXT    NOT NULL,
            base_revision   INTEGER NOT NULL,
            target_revision INTEGER NOT NULL,
            result_json     TEXT    NOT NULL,
            actor_id        TEXT
          )"#),
            ("dismissals-pk", "finding_dismissals", r#"CREATE TABLE finding_dismissals(
            project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            finding_id   TEXT NOT NULL,
            finding_kind TEXT NOT NULL,
            target_id    TEXT NOT NULL,
            fingerprint  TEXT NOT NULL,
            dismissed_at TEXT NOT NULL
          )"#),
            ("affected-reasons-pk", "affected_reasons", r#"CREATE TABLE affected_reasons(
            id                  TEXT    NOT NULL,
            project_id          TEXT    NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            affected_node_id    TEXT    NOT NULL,
            causal_node_id      TEXT    NOT NULL,
            causal_node_title   TEXT    NOT NULL,
            delta_days          INTEGER NOT NULL,
            causal_date_summary TEXT    NOT NULL,
            created_at          TEXT    NOT NULL,
            acknowledged_at     TEXT,
            FOREIGN KEY (affected_node_id, project_id) REFERENCES nodes(id, project_id) ON DELETE CASCADE,
            FOREIGN KEY (causal_node_id, project_id) REFERENCES nodes(id, project_id) ON DELETE CASCADE
          )"#),
            ("open-questions-pk", "node_open_questions", r#"CREATE TABLE node_open_questions(
            id              TEXT    NOT NULL,
            project_id      TEXT    NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            node_id         TEXT    NOT NULL,
            question_text   TEXT    NOT NULL,
            status          TEXT    NOT NULL CHECK(status IN ('OPEN','DECIDED')),
            decision_text   TEXT,
            position        INTEGER NOT NULL,
            resolved_at_iso TEXT,
            created_at_iso  TEXT    NOT NULL,
            FOREIGN KEY (node_id, project_id) REFERENCES nodes(id, project_id) ON DELETE CASCADE
          )"#),
            ("scenarios-pk", "forecast_scenarios", r#"CREATE TABLE forecast_scenarios(
            scenario_id          TEXT    NOT NULL,
            project_id           TEXT    NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            label                TEXT    NOT NULL,
            baseline_revision    INTEGER NOT NULL,
            baseline_fingerprint TEXT    NOT NULL,
            policy_version       TEXT    NOT NULL DEFAULT 'shared-capacity-v1',
            created_at_iso       TEXT    NOT NULL,
            baseline_json        TEXT    NOT NULL,
            patch_json           TEXT    NOT NULL
          )"#),
        ] {
            assert_candidate_rejected(&dir, tag, |conn| {
                rebuild_table_keep_references(conn, table, ddl);
            });
        }

        // `workspaces` without `PRIMARY KEY (id)`; the only foreign key that
        // points at it is dropped so SQLite's own checks stay green.
        assert_candidate_rejected(&dir, "workspaces-pk", |conn| {
            rebuild_table_keep_references(
                conn,
                "workspaces",
                r#"CREATE TABLE workspaces(
                id       TEXT    NOT NULL,
                name     TEXT    NOT NULL,
                position INTEGER NOT NULL
              );"#,
            );
            rebuild_table_keep_references(
                conn,
                "projects",
                r#"CREATE TABLE projects(
                id           TEXT PRIMARY KEY,
                name         TEXT NOT NULL,
                revision     INTEGER NOT NULL DEFAULT 0,
                workspace_id TEXT
              );
              CREATE INDEX projects_by_workspace ON projects(workspace_id, name);"#,
            );
        });

        // `phases` keeps `UNIQUE (id, project_id)` but loses `PRIMARY KEY (id)`;
        // `nodes.phase_id` is the one reference to `phases(id)`, so it goes.
        assert_candidate_rejected(&dir, "phases-pk", |conn| {
            rebuild_table_keep_references(
                conn,
                "phases",
                r#"CREATE TABLE phases(
                id          TEXT    NOT NULL,
                project_id  TEXT    NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                name        TEXT    NOT NULL,
                position    INTEGER NOT NULL,
                UNIQUE (id, project_id)
              );
              CREATE INDEX phases_by_project ON phases(project_id, position);"#,
            );
            rebuild_table_keep_references(conn, "nodes", NODES_DDL_WITHOUT_PHASE_REFERENCE);
        });

        // `phases` keeps `PRIMARY KEY (id)` but loses `UNIQUE (id, project_id)`.
        assert_candidate_rejected(&dir, "phases-project-unique", |conn| {
            rebuild_table_keep_references(
                conn,
                "phases",
                r#"CREATE TABLE phases(
                id          TEXT    PRIMARY KEY,
                project_id  TEXT    NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                name        TEXT    NOT NULL,
                position    INTEGER NOT NULL
              );
              CREATE INDEX phases_by_project ON phases(project_id, position);"#,
            );
        });

        // `nodes` keeps `UNIQUE (id, project_id)` and the sibling-order index
        // but loses `PRIMARY KEY (id)`.
        assert_candidate_rejected(&dir, "nodes-pk", |conn| {
            rebuild_table_keep_references(conn, "nodes", NODES_DDL_WITHOUT_PRIMARY_KEY);
        });

        // `nodes` keeps `PRIMARY KEY (id)` and the sibling-order index but loses
        // `UNIQUE (id, project_id)`; every reference to that composite key is
        // dropped so SQLite's own checks stay green.
        assert_candidate_rejected(&dir, "nodes-project-unique", |conn| {
            rebuild_table_keep_references(conn, "nodes", NODES_DDL_WITHOUT_COMPOSITE_UNIQUE);
            for (table, ddl) in [
                ("node_custom_fields", r#"CREATE TABLE node_custom_fields(
                project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                node_id     TEXT NOT NULL,
                field_key   TEXT NOT NULL,
                field_value TEXT,
                PRIMARY KEY (project_id, node_id, field_key)
              )"#),
                ("unlock_edges", r#"CREATE TABLE unlock_edges(
                id              TEXT NOT NULL PRIMARY KEY,
                project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                source_node_id  TEXT NOT NULL,
                target_node_id  TEXT NOT NULL,
                UNIQUE (project_id, source_node_id, target_node_id)
              );
              CREATE INDEX unlock_edges_by_source ON unlock_edges(project_id, source_node_id);
              CREATE INDEX unlock_edges_by_target ON unlock_edges(project_id, target_node_id);"#),
                ("affected_reasons", r#"CREATE TABLE affected_reasons(
                id                  TEXT    NOT NULL PRIMARY KEY,
                project_id          TEXT    NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                affected_node_id    TEXT    NOT NULL,
                causal_node_id      TEXT    NOT NULL,
                causal_node_title   TEXT    NOT NULL,
                delta_days          INTEGER NOT NULL,
                causal_date_summary TEXT    NOT NULL,
                created_at          TEXT    NOT NULL,
                acknowledged_at     TEXT
              );
              CREATE INDEX affected_reasons_by_node ON affected_reasons(project_id, affected_node_id);"#),
                ("node_open_questions", r#"CREATE TABLE node_open_questions(
                id              TEXT    PRIMARY KEY,
                project_id      TEXT    NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                node_id         TEXT    NOT NULL,
                question_text   TEXT    NOT NULL,
                status          TEXT    NOT NULL CHECK(status IN ('OPEN','DECIDED')),
                decision_text   TEXT,
                position        INTEGER NOT NULL,
                resolved_at_iso TEXT,
                created_at_iso  TEXT    NOT NULL
              );
              CREATE INDEX node_open_questions_by_node
                ON node_open_questions(project_id, node_id, position);"#),
            ] {
                rebuild_table_keep_references(conn, table, ddl);
            }
        });

        // Sibling ordering: every column and both table keys stay, only the
        // expression unique index behind `ON CONFLICT(project_id, IFNULL(parent_id, ''), position)`
        // is dropped.
        assert_candidate_rejected(&dir, "nodes-sibling-order", |conn| {
            conn.execute_batch("DROP INDEX nodes_sibling_order;").unwrap();
        });

        // `unlock_edges` keeps `UNIQUE (project_id, source_node_id, target_node_id)`
        // but loses `PRIMARY KEY (id)`.
        assert_candidate_rejected(&dir, "unlock-edges-pk", |conn| {
            rebuild_table_keep_references(
                conn,
                "unlock_edges",
                r#"CREATE TABLE unlock_edges(
                id              TEXT NOT NULL,
                project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                source_node_id  TEXT NOT NULL,
                target_node_id  TEXT NOT NULL,
                UNIQUE (project_id, source_node_id, target_node_id),
                FOREIGN KEY (source_node_id, project_id) REFERENCES nodes(id, project_id) ON DELETE CASCADE,
                FOREIGN KEY (target_node_id, project_id) REFERENCES nodes(id, project_id) ON DELETE CASCADE
              );
              CREATE INDEX unlock_edges_by_source ON unlock_edges(project_id, source_node_id);
              CREATE INDEX unlock_edges_by_target ON unlock_edges(project_id, target_node_id);"#,
            );
        });

        // `unlock_edges` keeps `PRIMARY KEY (id)` but loses the composite unique
        // key its dedup upsert targets.
        assert_candidate_rejected(&dir, "unlock-edges-unique", |conn| {
            rebuild_table_keep_references(
                conn,
                "unlock_edges",
                r#"CREATE TABLE unlock_edges(
                id              TEXT NOT NULL PRIMARY KEY,
                project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                source_node_id  TEXT NOT NULL,
                target_node_id  TEXT NOT NULL,
                FOREIGN KEY (source_node_id, project_id) REFERENCES nodes(id, project_id) ON DELETE CASCADE,
                FOREIGN KEY (target_node_id, project_id) REFERENCES nodes(id, project_id) ON DELETE CASCADE
              );
              CREATE INDEX unlock_edges_by_source ON unlock_edges(project_id, source_node_id);
              CREATE INDEX unlock_edges_by_target ON unlock_edges(project_id, target_node_id);"#,
            );
        });

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `nodes` as shipped, minus only `phase_id`'s reference to `phases(id)`.
    const NODES_DDL_WITHOUT_PHASE_REFERENCE: &str = "CREATE TABLE nodes(
            id                   TEXT    NOT NULL,
            project_id           TEXT    NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            parent_id            TEXT,
            title                TEXT    NOT NULL DEFAULT '',
            body_text            TEXT,
            position             INTEGER NOT NULL,
            node_type            TEXT,
            start_date           TEXT,
            end_date             TEXT,
            duration_days        INTEGER,
            schedule_source_mode TEXT,
            completed            BOOLEAN NOT NULL DEFAULT 0,
            effort_points        INTEGER,
            effort_points_done   INTEGER,
            strategic_weight     INTEGER,
            phase_id             TEXT,
            delivery_status      TEXT,
            PRIMARY KEY (id),
            UNIQUE (id, project_id),
            FOREIGN KEY (parent_id, project_id) REFERENCES nodes(id, project_id) ON DELETE CASCADE
          );
          CREATE UNIQUE INDEX nodes_sibling_order
            ON nodes(project_id, IFNULL(parent_id, ''), position);
          CREATE INDEX nodes_by_parent ON nodes(project_id, IFNULL(parent_id, ''), position);";

    /// `nodes` as shipped, minus `PRIMARY KEY (id)`.
    const NODES_DDL_WITHOUT_PRIMARY_KEY: &str = "CREATE TABLE nodes(
            id                   TEXT    NOT NULL,
            project_id           TEXT    NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            parent_id            TEXT,
            title                TEXT    NOT NULL DEFAULT '',
            body_text            TEXT,
            position             INTEGER NOT NULL,
            node_type            TEXT,
            start_date           TEXT,
            end_date             TEXT,
            duration_days        INTEGER,
            schedule_source_mode TEXT,
            completed            BOOLEAN NOT NULL DEFAULT 0,
            effort_points        INTEGER,
            effort_points_done   INTEGER,
            strategic_weight     INTEGER,
            phase_id             TEXT REFERENCES phases(id),
            delivery_status      TEXT,
            UNIQUE (id, project_id),
            FOREIGN KEY (parent_id, project_id) REFERENCES nodes(id, project_id) ON DELETE CASCADE
          );
          CREATE UNIQUE INDEX nodes_sibling_order
            ON nodes(project_id, IFNULL(parent_id, ''), position);
          CREATE INDEX nodes_by_parent ON nodes(project_id, IFNULL(parent_id, ''), position);";

    /// `nodes` as shipped, minus `UNIQUE (id, project_id)` and the self
    /// reference that depends on it.
    const NODES_DDL_WITHOUT_COMPOSITE_UNIQUE: &str = "CREATE TABLE nodes(
            id                   TEXT    NOT NULL,
            project_id           TEXT    NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            parent_id            TEXT,
            title                TEXT    NOT NULL DEFAULT '',
            body_text            TEXT,
            position             INTEGER NOT NULL,
            node_type            TEXT,
            start_date           TEXT,
            end_date             TEXT,
            duration_days        INTEGER,
            schedule_source_mode TEXT,
            completed            BOOLEAN NOT NULL DEFAULT 0,
            effort_points        INTEGER,
            effort_points_done   INTEGER,
            strategic_weight     INTEGER,
            phase_id             TEXT REFERENCES phases(id),
            delivery_status      TEXT,
            PRIMARY KEY (id)
          );
          CREATE UNIQUE INDEX nodes_sibling_order
            ON nodes(project_id, IFNULL(parent_id, ''), position);
          CREATE INDEX nodes_by_parent ON nodes(project_id, IFNULL(parent_id, ''), position);";

    /// The collaboration and recovery sidecars are queried and upserted on every
    /// shared-project write, so a candidate must carry all of them, their
    /// columns, and their conflict targets.
    #[test]
    fn verify_candidate_database_rejects_missing_collaboration_tables_columns_and_keys() {
        let dir = runtime_temp_dir("candidate-collaboration");

        // A dropped sidecar table is refused.
        for (tag, table) in [
            ("cursor-dropped", "collaboration_cursor"),
            ("outbox-dropped", "collaboration_outbox"),
            ("envelope-dropped", "collaboration_recovery_envelope"),
        ] {
            assert_candidate_rejected(&dir, tag, |conn| {
                conn.execute_batch(&format!("DROP TABLE {table};")).unwrap();
            });
        }

        // A dropped required column is refused, even on a table that keeps its key.
        assert_candidate_rejected(&dir, "cursor-column", |conn| {
            conn.execute_batch("ALTER TABLE collaboration_cursor DROP COLUMN stream_epoch;").unwrap();
        });
        assert_candidate_rejected(&dir, "outbox-column", |conn| {
            conn.execute_batch("ALTER TABLE collaboration_outbox DROP COLUMN group_id;").unwrap();
        });

        // Every sidecar table intact except for its primary/unique key.
        for (tag, table, ddl) in [
            ("outbox-pk", "collaboration_outbox", r#"CREATE TABLE collaboration_outbox(
            project_id        TEXT    NOT NULL,
            command_id        TEXT    NOT NULL,
            command_json      TEXT    NOT NULL,
            commit_attempt_id INTEGER NOT NULL,
            queued_at_iso     TEXT    NOT NULL,
            group_id          TEXT,
            group_index       INTEGER
          )"#),
            ("cursor-pk", "collaboration_cursor", r#"CREATE TABLE collaboration_cursor(
            project_id        TEXT    NOT NULL,
            cursor            INTEGER NOT NULL,
            stream_epoch      INTEGER,
            recovery_required INTEGER NOT NULL DEFAULT 0,
            recovery_reason   TEXT
          )"#),
            ("outbox-quarantine-pk", "collaboration_outbox_quarantine", r#"CREATE TABLE collaboration_outbox_quarantine(
            project_id         TEXT NOT NULL,
            command_id         TEXT NOT NULL,
            raw_json           TEXT,
            quarantined_at_iso TEXT NOT NULL
          )"#),
            ("confirmed-state-pk", "collaboration_confirmed_state", r#"CREATE TABLE collaboration_confirmed_state(
            project_id    TEXT NOT NULL,
            snapshot_json TEXT NOT NULL
          )"#),
            ("attempt-receipt-pk", "collaboration_attempt_receipt", r#"CREATE TABLE collaboration_attempt_receipt(
            project_id        TEXT    NOT NULL,
            command_id        TEXT    NOT NULL,
            commit_attempt_id INTEGER NOT NULL,
            command_json      TEXT    NOT NULL,
            result_json       TEXT    NOT NULL
          )"#),
            ("rejections-pk", "collaboration_rejections", r#"CREATE TABLE collaboration_rejections(
            project_id        TEXT    NOT NULL,
            command_id        TEXT    NOT NULL,
            command_json      TEXT    NOT NULL,
            commit_attempt_id INTEGER NOT NULL,
            queued_at_iso     TEXT    NOT NULL,
            reason            TEXT    NOT NULL
          );
          CREATE INDEX collaboration_rejections_by_project ON collaboration_rejections(project_id);"#),
            ("quarantine-metadata-pk", "collaboration_quarantine_metadata", r#"CREATE TABLE collaboration_quarantine_metadata(
            recovery_id   INTEGER NOT NULL,
            project_id    TEXT    NOT NULL,
            command_id    TEXT    NOT NULL,
            metadata_json TEXT    NOT NULL
          )"#),
            ("authoritative-history-pk", "collaboration_authoritative_history", r#"CREATE TABLE collaboration_authoritative_history(
            project_id      TEXT    NOT NULL,
            stream_epoch    INTEGER NOT NULL,
            server_revision INTEGER NOT NULL,
            entry_json      TEXT    NOT NULL
          )"#),
            ("recovery-envelope-pk", "collaboration_recovery_envelope", r#"CREATE TABLE collaboration_recovery_envelope(
            project_id    TEXT NOT NULL,
            envelope_json TEXT NOT NULL
          )"#),
            ("recovery-archive-pk", "collaboration_recovery_archive", r#"CREATE TABLE collaboration_recovery_archive(
            archive_id     INTEGER NOT NULL,
            project_id     TEXT    NOT NULL,
            prior_epoch    INTEGER,
            prior_cursor   INTEGER NOT NULL,
            reason         TEXT    NOT NULL,
            archive_json   TEXT    NOT NULL,
            created_at_iso TEXT    NOT NULL
          );
          CREATE INDEX collaboration_recovery_archive_by_project
            ON collaboration_recovery_archive(project_id, archive_id);"#),
        ] {
            assert_candidate_rejected(&dir, tag, |conn| {
                rebuild_table_keep_references(conn, table, ddl);
            });
        }

        // `UNIQUE` instead of a rowid alias: the `ON CONFLICT` probe prepares,
        // but runtime inserts omit the column and would insert NULL or fail.
        for (tag, table, ddl) in [
            ("quarantine-metadata-unique", "collaboration_quarantine_metadata", r#"CREATE TABLE collaboration_quarantine_metadata(
            recovery_id   INTEGER NOT NULL UNIQUE,
            project_id    TEXT    NOT NULL,
            command_id    TEXT    NOT NULL,
            metadata_json TEXT    NOT NULL
          )"#),
            ("recovery-archive-unique", "collaboration_recovery_archive", r#"CREATE TABLE collaboration_recovery_archive(
            archive_id     INTEGER NOT NULL UNIQUE,
            project_id     TEXT    NOT NULL,
            prior_epoch    INTEGER,
            prior_cursor   INTEGER NOT NULL,
            reason         TEXT    NOT NULL,
            archive_json   TEXT    NOT NULL,
            created_at_iso TEXT    NOT NULL
          );
          CREATE INDEX collaboration_recovery_archive_by_project
            ON collaboration_recovery_archive(project_id, archive_id);"#),
        ] {
            assert_candidate_rejected(&dir, tag, |conn| {
                rebuild_table_keep_references(conn, table, ddl);
            });
        }

        // `INT` is not the rowid-alias type, and a `WITHOUT ROWID` primary key
        // is not a generated rowid either — both still satisfy `ON CONFLICT`.
        assert_candidate_rejected(&dir, "quarantine-metadata-int-pk", |conn| {
            rebuild_table_keep_references(
                conn,
                "collaboration_quarantine_metadata",
                r#"CREATE TABLE collaboration_quarantine_metadata(
                recovery_id   INT  PRIMARY KEY,
                project_id    TEXT NOT NULL,
                command_id    TEXT NOT NULL,
                metadata_json TEXT NOT NULL
              )"#,
            );
        });
        // `INTEGER PRIMARY KEY DESC` is a legacy exception: SQLite indexes it
        // rather than aliasing the rowid, so inserts omitting it store NULL.
        assert_candidate_rejected(&dir, "quarantine-metadata-desc-pk", |conn| {
            rebuild_table_keep_references(
                conn,
                "collaboration_quarantine_metadata",
                r#"CREATE TABLE collaboration_quarantine_metadata(
                recovery_id   INTEGER PRIMARY KEY DESC,
                project_id    TEXT NOT NULL,
                command_id    TEXT NOT NULL,
                metadata_json TEXT NOT NULL
              )"#,
            );
        });
        assert_candidate_rejected(&dir, "recovery-archive-without-rowid", |conn| {
            rebuild_table_keep_references(
                conn,
                "collaboration_recovery_archive",
                r#"CREATE TABLE collaboration_recovery_archive(
                archive_id     INTEGER PRIMARY KEY,
                project_id     TEXT    NOT NULL,
                prior_epoch    INTEGER,
                prior_cursor   INTEGER NOT NULL,
                reason         TEXT    NOT NULL,
                archive_json   TEXT    NOT NULL,
                created_at_iso TEXT    NOT NULL
              ) WITHOUT ROWID;
              CREATE INDEX collaboration_recovery_archive_by_project
                ON collaboration_recovery_archive(project_id, archive_id);"#,
            );
        });

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn verify_candidate_database_accepts_migrated_baseline_v4_database() {
        use crate::db::schema::BASELINE_SCHEMA_VERSION;
        let dir = runtime_temp_dir("candidate-baseline-v4");
        let path = dir.join("candidate-baseline-v4.sqlite");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
            for ddl in crate::db::schema::PRODUCT_SCHEMA_DDL.iter() {
                conn.execute_batch(ddl).unwrap();
            }
            // Roll the copy back to the pre-v5 shape: the columns and tables
            // every later step adds are removed again.
            for (table, columns) in [
                ("view_state", &["pan_x", "pan_y", "scale", "nav_collapsed"][..]),
                ("forecast_plans", &["blocked_feature_ids", "planning_level", "roster", "assignments", "sprint_plan"][..]),
            ] {
                for column in columns {
                    conn.execute_batch(&format!("ALTER TABLE {table} DROP COLUMN {column};")).unwrap();
                }
            }
            // `projects_by_workspace` indexes the column about to be dropped.
            conn.execute_batch("DROP INDEX IF EXISTS projects_by_workspace;").unwrap();
            for (table, column) in [
                ("nodes", "delivery_status"),
                ("nodes", "effort_points_done"),
                ("product_command_receipt", "actor_id"),
                ("projects", "workspace_id"),
            ] {
                conn.execute_batch(&format!("ALTER TABLE {table} DROP COLUMN {column};")).unwrap();
            }
            conn.execute_batch(
                "DROP TABLE forecast_plans; DROP TABLE forecast_scenarios; DROP TABLE workspaces;
                 DROP TABLE app_settings; DROP TABLE node_open_questions;",
            ).unwrap();
            conn.execute(
                "INSERT INTO projects(id, name, revision) VALUES('018f3a80-0000-7000-8000-0000000000d1', 'Legacy', 3)",
                [],
            ).unwrap();
            conn.pragma_update(None, "application_id", PMAPP_APPLICATION_ID).unwrap();
            conn.pragma_update(None, "user_version", BASELINE_SCHEMA_VERSION).unwrap();
        }
        assert_eq!(
            verify_candidate_database(&path),
            Ok((BASELINE_SCHEMA_VERSION, 1)),
            "a genuine v4 backup must still migrate and pass every runtime-upsert probe"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn open_memory() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        for ddl in crate::db::schema::PRODUCT_SCHEMA_DDL.iter() {
            conn.execute_batch(ddl).unwrap();
        }
        conn
    }

    #[test]
    fn batch_import_joins_the_active_workspace() {
        let mut conn = open_memory();
        crate::db::workspace::ensure_default_workspace(&conn).unwrap();
        let active = crate::db::workspace::read_active_workspace_id(&conn).unwrap();
        assert!(active.is_some());
        let snapshot = portable_snapshot_fixture();
        let result = batch_import_portable(&mut conn, &snapshot).unwrap();
        assert_eq!(result["ok"], true);
        let workspace_id: Option<String> = conn
            .query_row(
                "SELECT workspace_id FROM projects WHERE id = ?1",
                [&snapshot.project_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(workspace_id, active);
    }

    #[test]
    fn batch_import_inserts_full_graph_atomically() {
        let mut conn = open_memory();
        let snapshot = portable_snapshot_fixture();
        let result = batch_import_portable(&mut conn, &snapshot).unwrap();
        assert_eq!(result["ok"], true);

        let node_count: i64 = conn
            .query_row("SELECT COUNT(1) FROM nodes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(node_count, 2);
        let phase_count: i64 = conn
            .query_row("SELECT COUNT(1) FROM phases", [], |r| r.get(0))
            .unwrap();
        assert_eq!(phase_count, 1);
        let edge_count: i64 = conn
            .query_row("SELECT COUNT(1) FROM unlock_edges", [], |r| r.get(0))
            .unwrap();
        assert_eq!(edge_count, 1);
        let field_count: i64 = conn
            .query_row("SELECT COUNT(1) FROM node_custom_fields", [], |r| r.get(0))
            .unwrap();
        assert_eq!(field_count, 1);
        let template_count: i64 = conn
            .query_row("SELECT COUNT(1) FROM type_template_fields", [], |r| r.get(0))
            .unwrap();
        assert_eq!(template_count, 1);
        let dismissal_count: i64 = conn
            .query_row("SELECT COUNT(1) FROM finding_dismissals", [], |r| r.get(0))
            .unwrap();
        assert_eq!(dismissal_count, 1);
        let reason_count: i64 = conn
            .query_row("SELECT COUNT(1) FROM affected_reasons", [], |r| r.get(0))
            .unwrap();
        assert_eq!(reason_count, 1);
        let question_count: i64 = conn
            .query_row("SELECT COUNT(1) FROM node_open_questions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(question_count, 1);

        // Epic 18: the forecast plan is written inside the same transaction.
        let (ids_json, policy): (String, String) = conn
            .query_row(
                "SELECT selected_feature_ids, policy_version FROM forecast_plans WHERE project_id = ?1",
                ["018f3a80-0000-7000-8000-000000000001"],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(policy, "shared-capacity-v1");
        assert!(ids_json.contains("018f3a80-0000-7000-8000-000000000021"));
    }

    #[test]
    fn query_project_snapshot_round_trips_the_forecast_plan() {
        let mut conn = open_memory();
        let snapshot = portable_snapshot_fixture();
        batch_import_portable(&mut conn, &snapshot).unwrap();

        let rows = query_project_snapshot(&conn, "018f3a80-0000-7000-8000-000000000001").unwrap();
        let plan = rows.forecast_plan.expect("native snapshot must carry the forecast plan");
        assert_eq!(plan.policy_version, "shared-capacity-v1");
        assert_eq!(plan.points_per_sprint, Some(10));
        assert_eq!(plan.sprint_length_days, Some(14));
        assert_eq!(plan.start_sprint_ordinal, Some(12));
        assert_eq!(plan.start_date.as_deref(), Some("2026-09-07"));
        assert_eq!(
            plan.selected_feature_ids,
            vec!["018f3a80-0000-7000-8000-000000000021".to_string()]
        );
        assert!(plan.parallel_groups.is_empty());
    }

    #[test]
    fn query_project_snapshot_has_no_forecast_plan_for_a_project_without_one() {
        let conn = open_memory();
        let rows = query_project_snapshot(&conn, "018f3a80-0000-7000-8000-0000000000fe").unwrap();
        assert!(rows.forecast_plan.is_none());
        assert!(rows.forecast_plan_error.is_none(), "no plan is not a corrupt plan");
    }

    // ── A corrupt plan cell is surfaced, never read as empty ────────────
    //
    // Parity with the browser's `queryAnalysisSnapshot`: the plan is omitted,
    // `forecast_plan_error` names the column, and the rest of the snapshot
    // (nodes, phases, edges) stays readable so coherence analysis keeps
    // running. Before this, roster/assignments fell back to empty with
    // `unwrap_or_default()` and the scope columns failed the whole snapshot.

    const PLAN_PROJECT: &str = "018f3a80-0000-7000-8000-000000000001";

    fn snapshot_with_plan_cell(column: &str, value: &str) -> ProjectSnapshotRows {
        let mut conn = open_memory();
        batch_import_portable(&mut conn, &portable_snapshot_fixture()).unwrap();
        conn.execute(
            &format!("UPDATE forecast_plans SET {column} = ?1 WHERE project_id = ?2"),
            rusqlite::params![value, PLAN_PROJECT],
        )
        .unwrap();
        query_project_snapshot(&conn, PLAN_PROJECT).expect("a corrupt plan cell must not fail the snapshot")
    }

    fn assert_corrupt_plan_surfaced(rows: &ProjectSnapshotRows, column: &str) {
        assert!(rows.forecast_plan.is_none(), "{column}: a corrupt plan must be omitted, not read as empty");
        assert_eq!(rows.forecast_plan_error.as_deref(), Some(format!("FORECAST_PLAN_CORRUPT: {column}").as_str()));
        assert!(!rows.nodes.is_empty(), "{column}: the rest of the snapshot must stay readable");
    }

    #[test]
    fn a_healthy_plan_carries_no_corruption_marker() {
        let mut conn = open_memory();
        batch_import_portable(&mut conn, &portable_snapshot_fixture()).unwrap();
        let rows = query_project_snapshot(&conn, PLAN_PROJECT).unwrap();
        assert!(rows.forecast_plan.is_some());
        assert!(rows.forecast_plan_error.is_none());
        let json = serde_json::to_value(&rows).unwrap();
        assert!(json.get("forecastPlanError").is_none(), "absent marker is not serialized");
    }

    #[test]
    fn a_corrupt_roster_cell_is_surfaced_not_read_as_an_empty_roster() {
        let rows = snapshot_with_plan_cell("roster", "not json at all");
        assert_corrupt_plan_surfaced(&rows, "roster");
        let json = serde_json::to_value(&rows).unwrap();
        assert_eq!(json["forecastPlanError"], "FORECAST_PLAN_CORRUPT: roster");
        assert!(json.get("forecastPlan").is_none());
    }

    #[test]
    fn a_mis_keyed_roster_is_corrupt_not_empty() {
        // The exact shape a Rust test fixture stored until Story 22.10:
        // `personId` instead of the `id` the DTO requires.
        let rows = snapshot_with_plan_cell(
            "roster",
            r#"[{"personId":"0198a000-0000-7000-8000-000000000004","name":"Alice","weightUnits":1000}]"#,
        );
        assert_corrupt_plan_surfaced(&rows, "roster");
    }

    #[test]
    fn a_corrupt_assignments_cell_is_surfaced_not_read_as_empty() {
        for value in ["{", r#"{"018f3a80-0000-7000-8000-000000000021":"not-an-array"}"#, "[]"] {
            let rows = snapshot_with_plan_cell("assignments", value);
            assert_corrupt_plan_surfaced(&rows, "assignments");
        }
    }

    #[test]
    fn a_corrupt_scope_cell_no_longer_fails_the_whole_snapshot() {
        // Previously `RepositoryError::Internal` for the entire project, which
        // also took down the native outline that reads the same snapshot.
        for column in ["selected_feature_ids", "parallel_groups", "blocked_feature_ids"] {
            let rows = snapshot_with_plan_cell(column, "{broken");
            assert_corrupt_plan_surfaced(&rows, column);
        }
    }

    #[test]
    fn batch_import_rejects_duplicate_project_without_mutation() {
        let mut conn = open_memory();
        let snapshot = portable_snapshot_fixture();
        let first = batch_import_portable(&mut conn, &snapshot).unwrap();
        assert_eq!(first["ok"], true);

        let second = batch_import_portable(&mut conn, &snapshot).unwrap();
        assert_eq!(second["ok"], false);
        assert_eq!(second["code"], "DUPLICATE_PROJECT_ID");

        let node_count: i64 = conn
            .query_row("SELECT COUNT(1) FROM nodes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(node_count, 2, "duplicate import must not double-insert");
    }

    #[test]
    fn batch_import_failure_rolls_back_and_leaves_existing_projects_unchanged() {
        let mut conn = open_memory();
        // Seed an existing project that must survive a failing import.
        conn.execute(
            "INSERT INTO projects(id, name, revision) VALUES('018f3a80-0000-7000-8000-0000000000ee', 'Existing', 1)",
            [],
        )
        .unwrap();

        let mut snapshot = portable_snapshot_fixture();
        // Force a foreign-key failure mid-import: a phase id that does not exist.
        snapshot.nodes[1].phase_id = Some("018f3a80-0000-7000-8000-00000000ffff".to_string());
        let result = batch_import_portable(&mut conn, &snapshot);
        assert!(result.is_err());

        let node_count: i64 = conn
            .query_row("SELECT COUNT(1) FROM nodes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(node_count, 0, "failed import must leave zero partial node rows");
        let project_count: i64 = conn
            .query_row("SELECT COUNT(1) FROM projects", [], |r| r.get(0))
            .unwrap();
        assert_eq!(project_count, 1, "existing project must be untouched");
    }

    #[test]
    fn batch_import_and_query_snapshot_round_trips_staffed_and_shared_scenarios() {
        let mut conn = open_memory();
        let mut snapshot = portable_snapshot_fixture();

        let shared_scenario = serde_json::json!({
            "scenarioId": "018f3a80-0000-7000-8000-000000000081",
            "label": "Shared History",
            "baselineRevision": 1,
            "baselineFingerprint": "fp1",
            "policyVersion": "shared-capacity-v1",
            "createdAtISO": "2026-09-01T00:00:00.000Z",
            "baseline": {
                "planningLevel": "Feature",
                "orderedScope": ["018f3a80-0000-7000-8000-000000000021"],
                "configuration": { "pointsPerSprint": 10, "sprintLengthDays": 14, "cadence": "fixed-contiguous", "startSprintOrdinal": 1, "startDate": "2026-09-07" },
                "parallelGroups": [],
                "blockedFeatureIds": [],
                "factMap": { "018f3a80-0000-7000-8000-000000000021": { "effortPoints": 5, "projectId": "018f3a80-0000-7000-8000-000000000001", "ancestorIds": [], "nodeType": "Feature" } }
            },
            "patch": { "pointsPerSprint": 15 }
        });

        let staffed_scenario = serde_json::json!({
            "scenarioId": "018f3a80-0000-7000-8000-000000000082",
            "label": "Staffed History with Idle Person",
            "baselineRevision": 1,
            "baselineFingerprint": "fp2",
            "policyVersion": "staffed-capacity-v1",
            "createdAtISO": "2026-09-02T00:00:00.000Z",
            "baseline": {
                "planningLevel": "Feature",
                "orderedScope": ["018f3a80-0000-7000-8000-000000000021"],
                "configuration": { "pointsPerSprint": 10, "sprintLengthDays": 14, "cadence": "fixed-contiguous", "startSprintOrdinal": 1, "startDate": "2026-09-07" },
                "parallelGroups": [],
                "blockedFeatureIds": [],
                "roster": [
                    { "id": "018f3a80-0000-7000-8000-0000000000b1", "name": "Alice", "weightUnits": 1000 },
                    { "id": "018f3a80-0000-7000-8000-0000000000b2", "name": "Bob", "weightUnits": 500 } // idle: no assignments
                ],
                "assignments": {
                    "018f3a80-0000-7000-8000-000000000021": ["018f3a80-0000-7000-8000-0000000000b1"]
                },
                "factMap": { "018f3a80-0000-7000-8000-000000000021": { "effortPoints": 5, "projectId": "018f3a80-0000-7000-8000-000000000001", "ancestorIds": [], "nodeType": "Feature" } }
            },
            "patch": {
                "weightOverrides": { "018f3a80-0000-7000-8000-0000000000b2": 1000 },
                "assignmentOverrides": { "018f3a80-0000-7000-8000-000000000021": ["018f3a80-0000-7000-8000-0000000000b2"] }
            }
        });

        snapshot.forecast_scenarios = vec![shared_scenario, staffed_scenario];

        let result = batch_import_portable(&mut conn, &snapshot).unwrap();
        assert_eq!(result["ok"], true);

        let rows = query_project_snapshot(&conn, "018f3a80-0000-7000-8000-000000000001").unwrap();
        assert_eq!(rows.forecast_scenarios.len(), 2);

        let s1 = &rows.forecast_scenarios[0];
        assert_eq!(s1["scenarioId"], "018f3a80-0000-7000-8000-000000000081");
        assert_eq!(s1["policyVersion"], "shared-capacity-v1");
        assert_eq!(s1["baseline"]["roster"], serde_json::Value::Null);

        let s2 = &rows.forecast_scenarios[1];
        assert_eq!(s2["scenarioId"], "018f3a80-0000-7000-8000-000000000082");
        assert_eq!(s2["policyVersion"], "staffed-capacity-v1");
        assert_eq!(s2["baseline"]["roster"].as_array().unwrap().len(), 2);
        assert_eq!(s2["baseline"]["roster"][1]["name"], "Bob");
        assert_eq!(s2["patch"]["weightOverrides"]["018f3a80-0000-7000-8000-0000000000b2"], 1000);
        assert_eq!(
            s2["patch"]["assignmentOverrides"]["018f3a80-0000-7000-8000-000000000021"][0],
            "018f3a80-0000-7000-8000-0000000000b2"
        );
    }

    /// A `Drop`-based guard cannot await, so `try_resume_intake` must enqueue
    /// `ResumeIntake` synchronously. If it were spawned instead, a command
    /// submitted right after the guard dropped could reach the actor first and
    /// fail with `ShuttingDown` — this pins the FIFO ordering.
    #[tokio::test]
    async fn try_resume_intake_enqueues_before_subsequent_apply() {
        let path = std::env::temp_dir().join(format!(
            "pmapp-try-resume-{}-{}.sqlite",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let runtime = RepositoryRuntime::new(path.clone());
        runtime.open().await.unwrap();

        let command = || {
            ProductCommand::CreateProject(crate::protocol::commands::CreateProjectCommand {
                type_name: String::new(),
                protocol_version: crate::protocol::commands::PROTOCOL_VERSION.to_string(),
                command_id: "018f3a80-0000-7000-8000-0000000000a2".to_string(),
                project_id: "018f3a80-0000-7000-8000-0000000000a1".to_string(),
                base_revision: 0,
                expected_revision: 1,
                actor_id: None,
                name: "After Export".to_string(),
            })
        };

        runtime.pause_intake().await.unwrap();
        assert!(matches!(
            runtime.apply(command()).await,
            Err(RepositoryError::ShuttingDown)
        ));

        assert!(runtime.try_resume_intake(), "queue must accept the enqueue");
        // No `.await` between the enqueue above and this submission: the
        // resume sits ahead of the command on the same FIFO queue.
        assert!(matches!(
            runtime.apply(command()).await,
            Ok(ProductCommandResult::ProductCommandApplied(_))
        ));
        assert!(!runtime.is_intake_paused());

        runtime.close().await.unwrap();
        let _ = std::fs::remove_file(&path);
    }

    // ── Restore lifecycle (BF-1239c739) ────────────────────────────────────

    fn runtime_temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "pmapp-runtime-restore-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn create_project_command(command_id: &str, project_id: &str, name: &str) -> ProductCommand {
        ProductCommand::CreateProject(crate::protocol::commands::CreateProjectCommand {
            type_name: String::new(),
            protocol_version: crate::protocol::commands::PROTOCOL_VERSION.to_string(),
            command_id: command_id.to_string(),
            project_id: project_id.to_string(),
            base_revision: 0,
            expected_revision: 1,
            actor_id: None,
            name: name.to_string(),
        })
    }

    fn sample_view_state(project_id: &str, view_id: &str) -> ViewStateRow {
        ViewStateRow {
            project_id: project_id.to_string(),
            view_id: view_id.to_string(),
            view_state_revision: 1,
            collapsed_node_ids: "[]".to_string(),
            zoom_root_id: None,
            scroll_top: 0.0,
            focused_theme_id: None,
            date_window_start: None,
            date_window_end: None,
            granularity: Some("week".to_string()),
            pan_x: 0.0,
            pan_y: 0.0,
            scale: 1.0,
            nav_collapsed: false,
        }
    }

    #[tokio::test]
    async fn pause_intake_blocks_workspace_view_state_and_portable_import_writes() {
        let dir = runtime_temp_dir("pause-gating");
        let db_path = dir.join("pmapp.sqlite");
        let runtime = RepositoryRuntime::new(db_path.clone());
        runtime.open().await.unwrap();

        let project_id = "018f3a80-0000-7000-8000-0000000000a1";
        runtime
            .apply(create_project_command(
                "018f3a80-0000-7000-8000-0000000000a2",
                project_id,
                "Original",
            ))
            .await
            .unwrap();

        let workspace_id = runtime
            .query_workspace_registry()
            .await
            .unwrap()
            .active_workspace_id;

        runtime.pause_intake().await.unwrap();
        assert!(runtime.is_intake_paused());

        assert_eq!(
            runtime
                .mutate_workspace(WorkspaceMutation::Create {
                    workspace_id: "018f3a80-0000-7000-8000-0000000000a3".to_string(),
                    name: "Blocked".to_string(),
                })
                .await
                .unwrap_err(),
            RepositoryError::ShuttingDown
        );
        assert_eq!(
            runtime
                .upsert_view_state(
                    project_id.to_string(),
                    "outline".to_string(),
                    sample_view_state(project_id, "outline"),
                )
                .await
                .unwrap_err(),
            RepositoryError::ShuttingDown
        );
        assert_eq!(
            runtime
                .batch_import_portable(portable_snapshot_fixture())
                .await
                .unwrap_err(),
            RepositoryError::ShuttingDown
        );
        assert_eq!(
            runtime
                .local_file_operation(
                    "write".to_string(),
                    serde_json::json!({"projectId": project_id, "expectedRevision": 0, "stateJson": "{}"}),
                )
                .await
                .unwrap_err(),
            RepositoryError::ShuttingDown
        );

        runtime.resume_intake().await.unwrap();
        assert!(!runtime.is_intake_paused());

        // Writes are accepted again once intake resumes.
        runtime
            .upsert_view_state(
                project_id.to_string(),
                "outline".to_string(),
                sample_view_state(project_id, "outline"),
            )
            .await
            .unwrap();
        assert_eq!(
            runtime
                .mutate_workspace(WorkspaceMutation::Create {
                    workspace_id: "018f3a80-0000-7000-8000-0000000000a3".to_string(),
                    name: "Allowed".to_string(),
                })
                .await
                .map(|_| ())
                .is_ok(),
            true
        );
        // The paused workspace create left nothing behind and the resumed one
        // resolved against the one-time default workspace backfill.
        assert!(workspace_id.len() > 0);

        runtime.close().await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn checkpoint_and_close_rejects_busy_wal_and_preserves_committed_frames() {
        let dir = runtime_temp_dir("busy-wal");
        let db_path = dir.join("pmapp.sqlite");
        let runtime = RepositoryRuntime::new(db_path.clone());
        runtime.open().await.unwrap();

        let project_id = "018f3a80-0000-7000-8000-0000000000b1";
        runtime
            .apply(create_project_command(
                "018f3a80-0000-7000-8000-0000000000b2",
                project_id,
                "Before",
            ))
            .await
            .unwrap();

        // A second connection with an open read transaction pins the WAL, so a
        // TRUNCATE checkpoint reports busy and must not be treated as closed.
        let reader = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_WRITE).unwrap();
        reader.execute_batch("BEGIN; SELECT COUNT(1) FROM projects;").unwrap();

        runtime
            .mutate_workspace(WorkspaceMutation::Rename {
                workspace_id: runtime
                    .query_workspace_registry()
                    .await
                    .unwrap()
                    .active_workspace_id,
                name: "Renamed while pinned".to_string(),
            })
            .await
            .unwrap();

        assert_eq!(
            runtime.checkpoint_and_close().await,
            Err(RepositoryError::Internal)
        );
        assert!(runtime.is_open(), "a busy checkpoint must keep the handle open");

        drop(reader);

        runtime.checkpoint_and_close().await.unwrap();
        assert!(!runtime.is_open());

        // The write committed into the WAL survived the retried checkpoint.
        runtime.open().await.unwrap();
        let registry = runtime.query_workspace_registry().await.unwrap();
        assert!(registry
            .workspaces
            .iter()
            .any(|w| w.name == "Renamed while pinned"));
        runtime.close().await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn open_blocks_when_restore_recovery_marker_present_and_does_not_create_empty_db() {
        let dir = runtime_temp_dir("recovery-marker");
        let db_path = dir.join("pmapp.sqlite");
        let marker = restore_recovery_marker_path(&db_path);
        assert_eq!(
            marker.file_name().unwrap().to_string_lossy(),
            "pmapp.sqlite.restore-pending"
        );
        std::fs::write(&marker, b"pending").unwrap();

        let runtime = RepositoryRuntime::new(db_path.clone());
        assert_eq!(
            runtime.open().await,
            Err(RepositoryError::restore_recovery_required())
        );
        assert!(!db_path.exists(), "open() must not create an empty database");
        assert!(!runtime.is_open());
        assert!(runtime.is_intake_paused());
        assert_eq!(
            runtime.query_projects().await.unwrap_err(),
            RepositoryError::StorageNotReady
        );

        // `open_after_restore` refuses both a missing file (no CREATE flag) and
        // a zero-byte file, instead of initializing an empty schema.
        std::fs::remove_file(&marker).unwrap();
        let runtime = RepositoryRuntime::new(db_path.clone());
        assert_eq!(
            runtime.open_after_restore().await,
            Err(RepositoryError::Internal)
        );
        assert!(!db_path.exists());

        std::fs::write(&db_path, b"").unwrap();
        assert_eq!(
            runtime.open_after_restore().await.unwrap_err(),
            RepositoryError::IntegrityFailed
        );
        assert_eq!(std::fs::metadata(&db_path).unwrap().len(), 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn begin_restore_blocks_ordinary_open_and_resume_until_finish_restore() {
        let dir = runtime_temp_dir("begin-restore");
        let db_path = dir.join("pmapp.sqlite");
        let runtime = RepositoryRuntime::new(db_path.clone());
        runtime.open().await.unwrap();
        assert_eq!(runtime.close_for_restore().await.unwrap_err(), RepositoryError::ShuttingDown);
        assert!(runtime.is_open());

        let state = runtime.begin_restore().await.unwrap();
        assert_eq!(state, RestoreBeginState { was_open: true, was_paused: false });
        assert!(runtime.is_intake_paused());
        assert_eq!(runtime.resume_intake().await.unwrap_err(), RepositoryError::ShuttingDown);
        assert_eq!(runtime.open().await.unwrap_err(), RepositoryError::ShuttingDown);
        assert_eq!(runtime.close().await.unwrap_err(), RepositoryError::ShuttingDown);
        assert!(runtime.is_open());
        assert!(runtime.is_intake_paused());

        runtime.checkpoint_and_close().await.unwrap();
        assert_eq!(runtime.close().await.unwrap_err(), RepositoryError::ShuttingDown);
        assert_eq!(runtime.open().await.unwrap_err(), RepositoryError::ShuttingDown);
        assert!(!runtime.is_open());
        assert_eq!(runtime.resume_intake().await.unwrap_err(), RepositoryError::ShuttingDown);
        assert!(runtime.is_intake_paused());

        // Resuming with no connection fails, stays paused, but leaves restore mode.
        assert_eq!(runtime.finish_restore(true).await.unwrap_err(), RepositoryError::restore_recovery_required());
        assert!(runtime.is_intake_paused());
        runtime.open().await.unwrap();
        assert!(runtime.is_open());

        // close_for_restore closes the connection while restoring.
        runtime.begin_restore().await.unwrap();
        runtime.close_for_restore().await.unwrap();
        assert!(!runtime.is_open());
        runtime.finish_restore(false).await.unwrap();
        runtime.open().await.unwrap();
        assert!(runtime.is_open());

        // With a live connection, finish_restore(true) resumes intake.
        runtime.begin_restore().await.unwrap();
        runtime.finish_restore(true).await.unwrap();
        assert!(!runtime.is_intake_paused());

        // finish_restore(false) leaves intake paused but ordinary resume works again.
        runtime.begin_restore().await.unwrap();
        runtime.finish_restore(false).await.unwrap();
        assert!(runtime.is_intake_paused());
        runtime.resume_intake().await.unwrap();
        assert!(!runtime.is_intake_paused());

        runtime.close().await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── IPC contract: shared fixture parity (FP-2e49a973) ──────────────────
    //
    // `src/adapters/persistence/fixtures/native-ipc-contract.json` is the one
    // canonical payload set that both languages assert against: Rust
    // deserializes and re-serializes it here, and
    // `src/adapters/persistence/native-ipc-contract.spec.ts` asserts the same
    // wire keys against the TypeScript DTOs and the serde attributes below.
    // Nothing else pins `#[serde(rename_all = "camelCase")]` to the TS
    // read-model, which is how `panX`/`panY`/`scale` once drifted (7d8c1d47).

    const IPC_CONTRACT_FIXTURE: &str =
        include_str!("../../../../src/adapters/persistence/fixtures/native-ipc-contract.json");

    fn ipc_contract_fixture() -> serde_json::Value {
        serde_json::from_str(IPC_CONTRACT_FIXTURE).expect("native IPC contract fixture is valid JSON")
    }

    /// Assert a round trip preserves every key and value exactly: the
    /// serialized form must equal the fixture object (not merely deserialize).
    fn assert_round_trips_exactly<T>(fixture_value: &serde_json::Value, label: &str)
    where
        T: serde::de::DeserializeOwned + serde::Serialize,
    {
        let parsed: T = serde_json::from_value(fixture_value.clone())
            .unwrap_or_else(|err| panic!("{label} must deserialize: {err}"));
        let reserialized = serde_json::to_value(&parsed)
            .unwrap_or_else(|err| panic!("{label} must serialize: {err}"));
        assert_eq!(&reserialized, fixture_value, "{label} must round-trip byte-for-byte equal");
        assert_same_object_keys(fixture_value, &reserialized, label);
    }

    /// Every object in the fixture keeps exactly the same key set after the
    /// round trip, including nested row objects and JSON cells.
    fn assert_same_object_keys(original: &serde_json::Value, round_tripped: &serde_json::Value, path: &str) {
        match (original, round_tripped) {
            (serde_json::Value::Object(left), serde_json::Value::Object(right)) => {
                let mut left_keys: Vec<&String> = left.keys().collect();
                let mut right_keys: Vec<&String> = right.keys().collect();
                left_keys.sort();
                right_keys.sort();
                assert_eq!(left_keys, right_keys, "{path}: nested object keys must be unchanged");
                for (key, value) in left {
                    assert_same_object_keys(value, &right[key], &format!("{path}.{key}"));
                }
            }
            (serde_json::Value::Array(left), serde_json::Value::Array(right)) => {
                assert_eq!(left.len(), right.len(), "{path}: array length must be unchanged");
                for (index, value) in left.iter().enumerate() {
                    assert_same_object_keys(value, &right[index], &format!("{path}[{index}]"));
                }
            }
            _ => {}
        }
    }

    #[test]
    fn ipc_contract_project_row_round_trips_exact_keys_and_values() {
        let fixture = ipc_contract_fixture();
        let row = &fixture["projectRow"];
        assert_round_trips_exactly::<ProjectRow>(row, "projectRow");

        let mut keys: Vec<&str> = row.as_object().expect("projectRow is an object").keys().map(String::as_str).collect();
        keys.sort();
        assert_eq!(keys, vec!["id", "name", "revision"], "projectRow wire keys");
    }

    #[test]
    fn ipc_contract_view_state_row_round_trips_exact_keys_and_values() {
        let fixture = ipc_contract_fixture();
        let row = &fixture["viewStateRow"];
        assert_round_trips_exactly::<ViewStateRow>(row, "viewStateRow");

        let mut keys: Vec<&str> =
            row.as_object().expect("viewStateRow is an object").keys().map(String::as_str).collect();
        keys.sort();
        assert_eq!(
            keys,
            vec![
                "collapsedNodeIds",
                "dateWindowEnd",
                "dateWindowStart",
                "focusedThemeId",
                "granularity",
                "navCollapsed",
                "panX",
                "panY",
                "projectId",
                "scale",
                "scrollTop",
                "viewId",
                "viewStateRevision",
                "zoomRootId",
            ],
            "viewStateRow wire keys (all 14 fields)"
        );

        let parsed: ViewStateRow = serde_json::from_value(row.clone()).unwrap();
        assert_eq!(parsed.pan_x, -120.5);
        assert_eq!(parsed.pan_y, 48.25);
        assert_eq!(parsed.scale, 1.5);
        assert!(parsed.nav_collapsed);
    }

    #[test]
    fn ipc_contract_view_state_row_rejects_missing_or_mistyped_viewport_fields() {
        let fixture = ipc_contract_fixture();
        let row = fixture["viewStateRow"].clone();
        serde_json::from_value::<ViewStateRow>(row.clone()).expect("the fixture row is valid");

        for required in ["panX", "panY", "scale", "navCollapsed"] {
            let mut without = row.clone();
            without.as_object_mut().unwrap().remove(required);
            assert!(
                serde_json::from_value::<ViewStateRow>(without).is_err(),
                "ViewStateRow must reject a payload omitting {required}"
            );
        }

        let mut mistyped_pan_x = row.clone();
        mistyped_pan_x["panX"] = serde_json::json!("not-a-number");
        assert!(
            serde_json::from_value::<ViewStateRow>(mistyped_pan_x).is_err(),
            "ViewStateRow must reject a string panX"
        );

        let mut null_pan_y = row.clone();
        null_pan_y["panY"] = serde_json::Value::Null;
        assert!(
            serde_json::from_value::<ViewStateRow>(null_pan_y).is_err(),
            "ViewStateRow must reject a null panY (f64, not Option<f64>)"
        );

        let mut null_scale = row.clone();
        null_scale["scale"] = serde_json::Value::Null;
        assert!(
            serde_json::from_value::<ViewStateRow>(null_scale).is_err(),
            "ViewStateRow must reject a null scale"
        );

        let mut null_nav_collapsed = row.clone();
        null_nav_collapsed["navCollapsed"] = serde_json::Value::Null;
        assert!(
            serde_json::from_value::<ViewStateRow>(null_nav_collapsed).is_err(),
            "ViewStateRow must reject a null navCollapsed"
        );
    }

    #[test]
    fn ipc_contract_project_snapshot_rows_round_trips_all_nested_dtos() {
        let fixture = ipc_contract_fixture();
        let snapshot = &fixture["projectSnapshot"];
        assert_round_trips_exactly::<ProjectSnapshotRows>(snapshot, "projectSnapshot");

        let parsed: ProjectSnapshotRows = serde_json::from_value(snapshot.clone()).unwrap();
        assert_eq!(parsed.type_template_fields.len(), 1, "typeTemplateFields is exercised");
        assert_eq!(parsed.type_template_fields[0].node_type, "Feature");
        assert_eq!(parsed.type_template_fields[0].position, 1);
        assert_eq!(parsed.nodes[1].effort_points_done, Some(3));
        assert_eq!(parsed.open_questions[0].resolved_at_iso.as_deref(), Some("2026-03-06T10:00:00.000Z"));
        assert_eq!(parsed.open_questions[0].created_at_iso, "2026-03-05T10:00:00.000Z");

        let plan = parsed.forecast_plan.expect("the healthy fixture carries a forecast plan");
        assert_eq!(plan.parallel_groups[0].feature_ids, vec!["019ffea0-0003-7000-8000-000000000003"]);
        assert_eq!(plan.roster[0].name, "Ada Lovelace");
        assert_eq!(plan.roster[0].weight_units, 100);
        assert_eq!(plan.planning_level, "Feature");
        assert_eq!(parsed.forecast_scenarios.len(), 1, "a persisted scenario is exercised");
        assert_eq!(
            parsed.forecast_scenarios[0]["projectId"],
            serde_json::json!("019ffea0-0000-7000-8000-000000000001"),
            "the persisted scenario keeps its top-level projectId"
        );
        assert!(parsed.forecast_plan_error.is_none());
    }

    #[test]
    fn ipc_contract_project_snapshot_omits_optional_forecast_fields_when_empty() {
        let fixture = ipc_contract_fixture();
        let snapshot = &fixture["projectSnapshotWithPlanError"];
        assert_round_trips_exactly::<ProjectSnapshotRows>(snapshot, "projectSnapshotWithPlanError");

        let reserialized = serde_json::to_value(
            serde_json::from_value::<ProjectSnapshotRows>(snapshot.clone()).unwrap(),
        )
        .unwrap();
        assert_eq!(reserialized["forecastPlanError"], serde_json::json!("FORECAST_PLAN_CORRUPT: roster"));
        assert!(reserialized.get("forecastPlan").is_none(), "forecastPlan must be skipped when None");
        assert!(reserialized.get("forecastScenarios").is_none(), "forecastScenarios must be skipped when empty");

        // All three optional forecast payloads absent: all three keys skipped.
        let mut all_absent = snapshot.clone();
        all_absent.as_object_mut().unwrap().remove("forecastPlanError");
        let reserialized = serde_json::to_value(
            serde_json::from_value::<ProjectSnapshotRows>(all_absent).unwrap(),
        )
        .unwrap();
        for key in ["forecastPlan", "forecastPlanError", "forecastScenarios"] {
            assert!(reserialized.get(key).is_none(), "{key} must be skipped when absent");
        }
    }
}
