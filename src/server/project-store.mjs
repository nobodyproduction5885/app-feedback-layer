import { DatabaseSync } from 'node:sqlite';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { badRequest, conflict, notFound } from './errors.mjs';
import { resolveAnchor } from './anchor-resolver.mjs';
import { validateAttachmentContent } from './attachment-validation.mjs';
import { assertIdentityMatches, readProjectIdentity } from './project-identity.mjs';
import {
  assertDatabaseBoundary,
  assertManagedDirectory,
  assertManagedFile,
  assertSchemaShape,
  databaseSidecarPaths,
  inspectSqliteReadOnly,
  isContained,
  lstatOrNull,
  removeCreatedArtifacts,
  samePath,
  strictSchemaVersion,
} from './storage-boundary.mjs';
import {
  displayAnnotationId,
  jsonText,
  MAX_IMPORT_ANNOTATIONS,
  MAX_IMPORT_ATTACHMENTS_PER_ANNOTATION,
  MAX_IMPORT_TOTAL_ATTACHMENT_BYTES,
  nowIso,
  parseJson,
  randomId,
  sanitizeFilename,
  sha256,
  stableStringify,
} from './utils.mjs';
import {
  normalizeAnchor,
  normalizeAnnotationInput,
  normalizeAnnotationPatch,
  normalizeNoteInput,
  normalizePromotionInput,
  normalizeSessionInput,
  normalizeVerificationInput,
} from './validation.mjs';

export const PROJECT_SCHEMA_VERSION = 2;
export const PROJECT_SCHEMA_V1 = Object.freeze({
  tables: {
    anchors: [
      'id:TEXT:0:1', 'annotation_id:TEXT:1:0', 'anchor_type:TEXT:1:0', 'stable_id:TEXT:0:0',
      'role:TEXT:0:0', 'accessible_name:TEXT:0:0', 'text_excerpt:TEXT:0:0', 'css_selector:TEXT:0:0',
      'dom_fingerprint:TEXT:0:0', 'tag_name:TEXT:0:0', 'attributes_json:TEXT:1:0', 'rect_json:TEXT:1:0',
      'parent_context:TEXT:0:0', 'component_hint:TEXT:0:0', 'route:TEXT:0:0', 'health:TEXT:1:0',
      'created_at:TEXT:1:0', 'updated_at:TEXT:1:0', 'revision:INTEGER:1:0',
    ],
    annotations: [
      'id:TEXT:0:1', 'session_id:TEXT:0:0', 'kind:TEXT:1:0', 'status:TEXT:1:0', 'priority:TEXT:1:0',
      'title:TEXT:1:0', 'observation:TEXT:1:0', 'desired_outcome:TEXT:0:0', 'why_it_matters:TEXT:0:0',
      'constraints_json:TEXT:1:0', 'tags_json:TEXT:1:0', 'route:TEXT:0:0', 'anchor_health:TEXT:1:0',
      'environment_json:TEXT:1:0', 'created_at:TEXT:1:0', 'updated_at:TEXT:1:0', 'resolved_at:TEXT:0:0',
      'verified_at:TEXT:0:0', 'revision:INTEGER:1:0',
    ],
    attachments: [
      'id:TEXT:0:1', 'annotation_id:TEXT:1:0', 'filename:TEXT:1:0', 'media_type:TEXT:1:0',
      'byte_length:INTEGER:1:0', 'sha256:TEXT:1:0', 'relative_path:TEXT:1:0', 'created_at:TEXT:1:0',
    ],
    events: [
      'id:TEXT:0:1', 'entity_type:TEXT:1:0', 'entity_id:TEXT:1:0', 'event_type:TEXT:1:0',
      'payload_json:TEXT:1:0', 'created_at:TEXT:1:0',
    ],
    notes: [
      'id:TEXT:0:1', 'annotation_id:TEXT:1:0', 'category:TEXT:1:0', 'body:TEXT:1:0',
      'author:TEXT:1:0', 'created_at:TEXT:1:0',
    ],
    promotions: [
      'id:TEXT:0:1', 'annotation_id:TEXT:1:0', 'destination:TEXT:1:0', 'status:TEXT:1:0',
      'external_ref:TEXT:0:0', 'preview_json:TEXT:1:0', 'created_at:TEXT:1:0', 'updated_at:TEXT:1:0',
    ],
    schema_meta: ['key:TEXT:0:1', 'value:TEXT:1:0'],
    sessions: [
      'id:TEXT:0:1', 'objective:TEXT:0:0', 'status:TEXT:1:0', 'started_at:TEXT:1:0', 'ended_at:TEXT:0:0',
      'app_version:TEXT:0:0', 'branch:TEXT:0:0', 'commit_sha:TEXT:0:0', 'route:TEXT:0:0', 'viewport_json:TEXT:1:0',
      'environment_json:TEXT:1:0', 'workspace_ref_json:TEXT:1:0', 'annotation_count:INTEGER:1:0', 'revision:INTEGER:1:0',
    ],
  },
  indexes: [
    'idx_annotations_session', 'idx_annotations_status_updated', 'idx_events_created',
    'idx_events_entity', 'idx_notes_annotation',
  ],
});

export const PROJECT_SCHEMA = Object.freeze({
  tables: {
    ...PROJECT_SCHEMA_V1.tables,
    anchors: [
      ...PROJECT_SCHEMA_V1.tables.anchors,
      'application_anchor:TEXT:0:0', 'text_fingerprint:TEXT:0:0', 'attribute_fingerprint:TEXT:0:0',
    ],
    anchor_history: [
      'id:TEXT:0:1', 'annotation_id:TEXT:1:0', 'prior_anchor_id:TEXT:1:0', 'anchor_type:TEXT:1:0',
      'stable_id:TEXT:0:0', 'role:TEXT:0:0', 'accessible_name:TEXT:0:0', 'text_excerpt:TEXT:0:0',
      'css_selector:TEXT:0:0', 'dom_fingerprint:TEXT:0:0', 'tag_name:TEXT:0:0', 'attributes_json:TEXT:1:0',
      'rect_json:TEXT:1:0', 'parent_context:TEXT:0:0', 'component_hint:TEXT:0:0', 'route:TEXT:0:0',
      'health:TEXT:1:0', 'prior_revision:INTEGER:1:0', 'replacement_reason:TEXT:1:0',
      'replacement_source:TEXT:1:0', 'resolution_state:TEXT:1:0', 'created_at:TEXT:1:0', 'replaced_at:TEXT:1:0',
      'application_anchor:TEXT:0:0', 'text_fingerprint:TEXT:0:0', 'attribute_fingerprint:TEXT:0:0',
    ],
    annotation_relations: [
      'id:TEXT:0:1', 'relation_type:TEXT:1:0', 'source_annotation_id:TEXT:1:0',
      'target_annotation_id:TEXT:1:0', 'operation_id:TEXT:1:0', 'provenance_json:TEXT:1:0', 'created_at:TEXT:1:0',
    ],
    attachment_controls: [
      'attachment_id:TEXT:0:1', 'review_excluded:INTEGER:1:0', 'export_excluded:INTEGER:1:0',
      'updated_at:TEXT:1:0', 'revision:INTEGER:1:0',
    ],
    operation_receipts: [
      'id:TEXT:0:1', 'operation_type:TEXT:1:0', 'idempotency_key:TEXT:1:0', 'request_digest:TEXT:1:0',
      'result_json:TEXT:1:0', 'created_at:TEXT:1:0',
    ],
    resolution_attempts: [
      'id:TEXT:0:1', 'annotation_id:TEXT:1:0', 'anchor_revision:INTEGER:1:0', 'route:TEXT:0:0',
      'build_context_json:TEXT:1:0', 'strategies_json:TEXT:1:0', 'candidates_json:TEXT:1:0',
      'score_components_json:TEXT:1:0', 'state:TEXT:1:0', 'selected_candidate_json:TEXT:0:0',
      'reason_codes_json:TEXT:1:0', 'decision_digest:TEXT:1:0', 'created_at:TEXT:1:0',
    ],
    verification_history: [
      'id:TEXT:0:1', 'annotation_id:TEXT:1:0', 'result:TEXT:1:0', 'note_id:TEXT:1:0',
      'annotation_revision:INTEGER:1:0', 'created_at:TEXT:1:0',
    ],
  },
  indexes: [
    ...PROJECT_SCHEMA_V1.indexes,
    'idx_anchor_history_annotation', 'idx_annotation_relations_source', 'idx_annotation_relations_target',
    'idx_operation_receipts_key', 'idx_resolution_attempts_annotation', 'idx_verification_history_annotation',
  ],
});

function storageError(message) {
  return badRequest(message, 'INVALID_STORAGE');
}

function bool(value) {
  return Boolean(Number(value));
}

function rowToSession(row) {
  if (!row) return null;
  return {
    id: row.id,
    objective: row.objective,
    status: row.status,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    appVersion: row.app_version,
    branch: row.branch,
    commitSha: row.commit_sha,
    route: row.route,
    viewport: parseJson(row.viewport_json, {}),
    environment: parseJson(row.environment_json, {}),
    workspaceRef: parseJson(row.workspace_ref_json, {}),
    annotationCount: Number(row.annotation_count || 0),
    revision: Number(row.revision || 1),
  };
}

function rowToAnnotation(row) {
  if (!row) return null;
  return {
    id: row.id,
    displayId: displayAnnotationId(row.id),
    sessionId: row.session_id,
    kind: row.kind,
    status: row.status,
    priority: row.priority,
    title: row.title,
    observation: row.observation,
    desiredOutcome: row.desired_outcome,
    whyItMatters: row.why_it_matters,
    constraints: parseJson(row.constraints_json, []),
    tags: parseJson(row.tags_json, []),
    route: row.route,
    anchorHealth: row.anchor_health,
    environment: parseJson(row.environment_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at,
    verifiedAt: row.verified_at,
    revision: Number(row.revision || 1),
  };
}

function rowToAnchor(row) {
  if (!row) return null;
  return {
    id: row.id,
    annotationId: row.annotation_id,
    anchorType: row.anchor_type,
    stableId: row.stable_id,
    applicationAnchor: row.application_anchor,
    role: row.role,
    accessibleName: row.accessible_name,
    textExcerpt: row.text_excerpt,
    textFingerprint: row.text_fingerprint,
    attributeFingerprint: row.attribute_fingerprint,
    cssSelector: row.css_selector,
    domFingerprint: row.dom_fingerprint,
    tagName: row.tag_name,
    attributes: parseJson(row.attributes_json, {}),
    rect: parseJson(row.rect_json, {}),
    parentContext: row.parent_context,
    componentHint: row.component_hint,
    route: row.route,
    health: row.health,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: Number(row.revision || 1),
  };
}

function rowToNote(row) {
  if (!row) return null;
  return {
    id: row.id,
    annotationId: row.annotation_id,
    category: row.category,
    body: row.body,
    author: row.author,
    createdAt: row.created_at,
  };
}

function rowToAttachment(row) {
  if (!row) return null;
  return {
    id: row.id,
    annotationId: row.annotation_id,
    filename: row.filename,
    mediaType: row.media_type,
    byteLength: Number(row.byte_length),
    sha256: row.sha256,
    relativePath: row.relative_path,
    createdAt: row.created_at,
  };
}

function rowToPromotion(row) {
  if (!row) return null;
  const preview = parseJson(row.preview_json, {});
  return {
    id: row.id,
    annotationId: row.annotation_id,
    destination: row.destination,
    status: row.destination === 'github-issues' && preview.contract === 'feedback-promotion@1' ? preview.state : row.status,
    externalRef: row.external_ref,
    preview,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToEvent(row) {
  if (!row) return null;
  return {
    id: row.id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    eventType: row.event_type,
    payload: parseJson(row.payload_json, {}),
    createdAt: row.created_at,
  };
}

function rowToAnchorHistory(row) {
  if (!row) return null;
  return {
    id: row.id, annotationId: row.annotation_id, priorAnchorId: row.prior_anchor_id,
    anchorType: row.anchor_type, stableId: row.stable_id, applicationAnchor: row.application_anchor,
    role: row.role, accessibleName: row.accessible_name, textExcerpt: row.text_excerpt,
    textFingerprint: row.text_fingerprint, attributeFingerprint: row.attribute_fingerprint,
    cssSelector: row.css_selector, domFingerprint: row.dom_fingerprint, tagName: row.tag_name,
    attributes: parseJson(row.attributes_json, {}), rect: parseJson(row.rect_json, {}),
    parentContext: row.parent_context, componentHint: row.component_hint, route: row.route,
    health: row.health, priorRevision: Number(row.prior_revision), replacementReason: row.replacement_reason,
    replacementSource: row.replacement_source, resolutionState: row.resolution_state,
    createdAt: row.created_at, replacedAt: row.replaced_at,
  };
}

function rowToResolutionAttempt(row) {
  if (!row) return null;
  return {
    id: row.id, annotationId: row.annotation_id, anchorRevision: Number(row.anchor_revision), route: row.route,
    buildContext: parseJson(row.build_context_json, {}), attemptedStrategies: parseJson(row.strategies_json, []),
    candidates: parseJson(row.candidates_json, []), scoreComponents: parseJson(row.score_components_json, {}),
    state: row.state, selectedCandidate: parseJson(row.selected_candidate_json, null),
    reasonCodes: parseJson(row.reason_codes_json, []), decisionDigest: row.decision_digest, createdAt: row.created_at,
  };
}

function rowToRelation(row) {
  if (!row) return null;
  return {
    id: row.id, relationType: row.relation_type, sourceAnnotationId: row.source_annotation_id,
    targetAnnotationId: row.target_annotation_id, operationId: row.operation_id,
    provenance: parseJson(row.provenance_json, {}), createdAt: row.created_at,
  };
}

function rowToVerification(row) {
  if (!row) return null;
  return {
    id: row.id, annotationId: row.annotation_id, result: row.result, noteId: row.note_id,
    annotationRevision: Number(row.annotation_revision), createdAt: row.created_at,
  };
}

function materialAnchor(anchor = {}) {
  return {
    anchorType: anchor.anchorType,
    stableId: anchor.stableId,
    applicationAnchor: anchor.applicationAnchor,
    role: anchor.role,
    accessibleName: anchor.accessibleName,
    textExcerpt: anchor.textExcerpt,
    textFingerprint: anchor.textFingerprint,
    attributeFingerprint: anchor.attributeFingerprint,
    cssSelector: anchor.cssSelector,
    domFingerprint: anchor.domFingerprint,
    tagName: anchor.tagName,
    attributes: anchor.attributes || {},
    rect: anchor.rect || {},
    parentContext: anchor.parentContext,
    componentHint: anchor.componentHint,
    route: anchor.route,
  };
}

function materialDomain(annotation = {}) {
  return {
    kind: annotation.kind,
    priority: annotation.priority,
    title: annotation.title,
    observation: annotation.observation,
    desiredOutcome: annotation.desiredOutcome,
    whyItMatters: annotation.whyItMatters,
    constraints: annotation.constraints || [],
    tags: annotation.tags || [],
    route: annotation.route,
  };
}

function materialNotes(notes = []) {
  return notes.map((note) => ({ category: note.category, body: note.body, author: note.author }));
}

function materialAttachments(attachments = []) {
  return attachments.map((attachment) => ({
    filename: sanitizeFilename(attachment.filename),
    mediaType: String(attachment.mediaType || '').toLowerCase(),
    byteLength: Number(attachment.byteLength),
    sha256: String(attachment.sha256 || '').toLowerCase(),
  })).toSorted((left, right) => stableStringify(left).localeCompare(stableStringify(right)));
}

function importedMaterial(normalized, notes, attachments) {
  return {
    domain: materialDomain(normalized),
    anchor: materialAnchor(normalized.anchor),
    environment: normalized.environment || {},
    notes: materialNotes(notes),
    attachments: materialAttachments(attachments),
  };
}

function existingMaterial(annotation) {
  return {
    domain: materialDomain(annotation),
    anchor: materialAnchor(annotation.anchor),
    environment: annotation.environment || {},
    notes: materialNotes(annotation.notes),
    attachments: materialAttachments(annotation.attachments),
  };
}

function materialDifferences(existing, imported) {
  if (!existing) return [];
  return ['domain', 'anchor', 'environment', 'notes', 'attachments']
    .filter((field) => stableStringify(existing[field]) !== stableStringify(imported[field]));
}

export class ProjectStore {
  #openOperations = 0;
  #closeRequested = false;

  constructor(project, { faultInjector = null } = {}) {
    this.project = project;
    this.feedbackDir = path.join(project.rootPath, '.feedback');
    this.dbPath = path.join(this.feedbackDir, 'feedback.sqlite');
    if (!samePath(project.storePath, this.dbPath)) throw storageError('Project database path must be the canonical .feedback/feedback.sqlite path.');
    this.attachmentsDir = path.join(this.feedbackDir, 'attachments');
    this.backupsDir = path.join(this.feedbackDir, 'backups');
    this.exportsDir = path.join(this.feedbackDir, 'exports');
    this.db = null;
    this.faultInjector = faultInjector;
    this.attachmentQueue = Promise.resolve();
  }

  async init() {
    const managedPaths = [
      this.attachmentsDir, this.backupsDir, this.exportsDir, this.dbPath,
      ...databaseSidecarPaths(this.dbPath),
    ];
    const existedBefore = new Set();
    for (const target of managedPaths) if (await lstatOrNull(target)) existedBefore.add(target);
    let db = null;
    let existingVersion = null;
    let migrationBackup = null;
    try {
      await assertManagedDirectory(this.project.rootPath, { label: 'Registered project root' });
      const canonicalRoot = await fs.realpath(this.project.rootPath);
      if (!samePath(canonicalRoot, this.project.rootPath)) throw storageError('Registered project root was replaced or redirected.');
      await assertManagedDirectory(this.feedbackDir, { label: 'Project feedback directory' });
      const identityPath = path.join(this.feedbackDir, 'project.json');
      const identity = await readProjectIdentity(identityPath, { root: this.feedbackDir });
      assertIdentityMatches(identity, this.project);
      const boundary = await assertDatabaseBoundary(this.dbPath, this.feedbackDir, 'Project database');
      if (boundary.database) {
        for (const [directory, label] of [
          [this.attachmentsDir, 'Attachment directory'],
          [this.backupsDir, 'Backup directory'],
          [this.exportsDir, 'Export directory'],
        ]) await assertManagedDirectory(directory, { label });
        try {
          await inspectSqliteReadOnly(this.dbPath, {
            label: 'Project database',
            supportedVersion: PROJECT_SCHEMA_VERSION,
            schema: PROJECT_SCHEMA,
          });
          existingVersion = PROJECT_SCHEMA_VERSION;
        } catch (error) {
          if (error?.code !== 'UNSUPPORTED_SCHEMA') throw error;
          await inspectSqliteReadOnly(this.dbPath, {
            label: 'Project database schema 1 migration source',
            supportedVersion: 1,
            schema: PROJECT_SCHEMA_V1,
          });
          existingVersion = 1;
          migrationBackup = await this.#createMigrationBackup();
        }
      } else {
        for (const directory of [this.attachmentsDir, this.backupsDir, this.exportsDir]) {
          const stat = await lstatOrNull(directory);
          if (stat) await assertManagedDirectory(directory, { label: 'Managed project directory' });
          else await fs.mkdir(directory);
        }
      }
      db = new DatabaseSync(this.dbPath, { timeout: 5_000 });
      db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
      if (!boundary.database) {
        await this.faultInjector?.('project_store_before_schema');
        this.#createSchema(db);
      } else if (existingVersion === 1) {
        db = await this.#migrateV1ToV2(db, migrationBackup);
      }
      db.exec('PRAGMA journal_mode = WAL;');
      this.db = db;
      await this.faultInjector?.('project_store_initialized');
      await this.#assertLayout();
      return this;
    } catch (error) {
      if (db) {
        if (this.db === db) this.db = null;
        try { db.close(); } catch {}
      } else {
        this.close();
      }
      await removeCreatedArtifacts([...managedPaths].reverse(), existedBefore);
      throw error;
    }
  }

  async #createMigrationBackup() {
    await this.faultInjector?.('migration_before_backup');
    const stamp = nowIso().replace(/[:.]/g, '-');
    const backupDir = path.join(this.backupsDir, `schema-v1-to-v2-${stamp}-${randomId('backup').slice(-12)}`);
    if (!isContained(this.backupsDir, backupDir) || samePath(this.backupsDir, backupDir)) throw storageError('Migration backup path escapes the managed directory.');
    await fs.mkdir(backupDir);
    const sourcePaths = [this.dbPath, ...databaseSidecarPaths(this.dbPath)];
    const files = [];
    try {
      for (const source of sourcePaths) {
        const stat = await lstatOrNull(source);
        if (!stat) continue;
        await assertManagedFile(source, { label: 'Migration source file', root: this.feedbackDir });
        const destination = path.join(backupDir, path.basename(source));
        await fs.copyFile(source, destination);
        const [sourceBytes, backupBytes] = await Promise.all([fs.readFile(source), fs.readFile(destination)]);
        const sourceHash = sha256(sourceBytes);
        const backupHash = sha256(backupBytes);
        if (sourceBytes.length !== backupBytes.length || sourceHash !== backupHash) throw storageError('Migration backup verification failed.');
        files.push({ name: path.basename(source), byteLength: sourceBytes.length, sha256: sourceHash });
      }
      if (!files.some((file) => file.name === path.basename(this.dbPath))) throw storageError('Migration backup is missing the project database.');
      await inspectSqliteReadOnly(path.join(backupDir, path.basename(this.dbPath)), {
        label: 'Verified schema 1 migration backup', supportedVersion: 1, schema: PROJECT_SCHEMA_V1,
      });
      const manifest = { format: 'feedback-layer-migration-backup-v1', fromSchema: 1, toSchema: 2, createdAt: nowIso(), files };
      await fs.writeFile(path.join(backupDir, 'migration.json'), `${stableStringify(manifest)}\n`, { flag: 'wx', mode: 0o600 });
      await this.faultInjector?.('migration_after_backup');
      return { backupDir, files, manifest };
    } catch (error) {
      await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async #restoreMigrationBackup(backup) {
    if (!backup?.backupDir || !isContained(this.backupsDir, backup.backupDir)) throw storageError('Migration backup cannot be restored safely.');
    const managed = [this.dbPath, ...databaseSidecarPaths(this.dbPath)];
    for (const target of managed) await fs.rm(target, { force: true });
    for (const file of backup.files) {
      const source = path.join(backup.backupDir, file.name);
      const destination = path.join(this.feedbackDir, file.name);
      await assertManagedFile(source, { label: 'Migration backup file', root: backup.backupDir });
      const bytes = await fs.readFile(source);
      if (bytes.length !== file.byteLength || sha256(bytes) !== file.sha256) throw storageError('Migration backup failed checksum verification during restore.');
      await fs.copyFile(source, destination);
    }
    await inspectSqliteReadOnly(this.dbPath, {
      label: 'Restored schema 1 project database', supportedVersion: 1, schema: PROJECT_SCHEMA_V1,
    });
  }

  async #migrateV1ToV2(openDatabase, backup) {
    let db = openDatabase;
    try {
      db.exec('BEGIN IMMEDIATE;');
      db.exec(`
        ALTER TABLE anchors ADD COLUMN application_anchor TEXT;
        ALTER TABLE anchors ADD COLUMN text_fingerprint TEXT;
        ALTER TABLE anchors ADD COLUMN attribute_fingerprint TEXT;
        CREATE TABLE anchor_history (
          id TEXT PRIMARY KEY, annotation_id TEXT NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
          prior_anchor_id TEXT NOT NULL, anchor_type TEXT NOT NULL, stable_id TEXT, role TEXT, accessible_name TEXT,
          text_excerpt TEXT, css_selector TEXT, dom_fingerprint TEXT, tag_name TEXT,
          attributes_json TEXT NOT NULL DEFAULT '{}', rect_json TEXT NOT NULL DEFAULT '{}', parent_context TEXT,
          component_hint TEXT, route TEXT, health TEXT NOT NULL, prior_revision INTEGER NOT NULL,
          replacement_reason TEXT NOT NULL, replacement_source TEXT NOT NULL,
          resolution_state TEXT NOT NULL CHECK(resolution_state IN ('unknown','resolved','ambiguous','stale','manual')),
          created_at TEXT NOT NULL, replaced_at TEXT NOT NULL, application_anchor TEXT,
          text_fingerprint TEXT, attribute_fingerprint TEXT
        );
        CREATE TABLE resolution_attempts (
          id TEXT PRIMARY KEY, annotation_id TEXT NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
          anchor_revision INTEGER NOT NULL, route TEXT, build_context_json TEXT NOT NULL DEFAULT '{}',
          strategies_json TEXT NOT NULL DEFAULT '[]', candidates_json TEXT NOT NULL DEFAULT '[]',
          score_components_json TEXT NOT NULL DEFAULT '{}',
          state TEXT NOT NULL CHECK(state IN ('resolved','ambiguous','stale','manual')),
          selected_candidate_json TEXT, reason_codes_json TEXT NOT NULL DEFAULT '[]',
          decision_digest TEXT NOT NULL, created_at TEXT NOT NULL
        );
        CREATE TABLE annotation_relations (
          id TEXT PRIMARY KEY, relation_type TEXT NOT NULL CHECK(relation_type IN ('merge_source','split_child','import_remap')),
          source_annotation_id TEXT NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
          target_annotation_id TEXT NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
          operation_id TEXT NOT NULL, provenance_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
        );
        CREATE TABLE operation_receipts (
          id TEXT PRIMARY KEY, operation_type TEXT NOT NULL, idempotency_key TEXT NOT NULL,
          request_digest TEXT NOT NULL, result_json TEXT NOT NULL, created_at TEXT NOT NULL
        );
        CREATE TABLE verification_history (
          id TEXT PRIMARY KEY, annotation_id TEXT NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
          result TEXT NOT NULL CHECK(result IN ('verified','still_failing','partial','not_applicable')),
          note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE RESTRICT,
          annotation_revision INTEGER NOT NULL, created_at TEXT NOT NULL
        );
        CREATE TABLE attachment_controls (
          attachment_id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
          review_excluded INTEGER NOT NULL DEFAULT 0 CHECK(review_excluded IN (0,1)),
          export_excluded INTEGER NOT NULL DEFAULT 0 CHECK(export_excluded IN (0,1)),
          updated_at TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1
        );
        CREATE INDEX idx_anchor_history_annotation ON anchor_history(annotation_id, replaced_at DESC);
        CREATE INDEX idx_resolution_attempts_annotation ON resolution_attempts(annotation_id, created_at DESC);
        CREATE INDEX idx_annotation_relations_source ON annotation_relations(source_annotation_id, created_at);
        CREATE INDEX idx_annotation_relations_target ON annotation_relations(target_annotation_id, created_at);
        CREATE UNIQUE INDEX idx_operation_receipts_key ON operation_receipts(operation_type, idempotency_key);
        CREATE INDEX idx_verification_history_annotation ON verification_history(annotation_id, created_at DESC);
      `);
      await this.faultInjector?.('migration_after_schema_creation');
      await this.faultInjector?.('migration_after_data_copy');
      const foreignKeys = db.prepare('SELECT * FROM pragma_foreign_key_check LIMIT 1').all();
      if (foreignKeys.length) throw storageError('Schema migration introduced a foreign-key violation.');
      db.prepare("UPDATE schema_meta SET value = '2' WHERE key = 'schema_version'").run();
      await this.faultInjector?.('migration_after_version_update');
      db.exec('COMMIT;');
      await this.faultInjector?.('migration_after_commit');
      db.close();
      db = null;
      await this.faultInjector?.('migration_before_reopen');
      await inspectSqliteReadOnly(this.dbPath, {
        label: 'Migrated project database', supportedVersion: PROJECT_SCHEMA_VERSION, schema: PROJECT_SCHEMA,
      });
      const reopened = new DatabaseSync(this.dbPath, { timeout: 5_000 });
      reopened.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
      db = reopened;
      await this.faultInjector?.('migration_after_reopen');
      return reopened;
    } catch (error) {
      if (db) {
        try { db.exec('ROLLBACK;'); } catch {}
        try { db.close(); } catch {}
        db = null;
      }
      await this.#restoreMigrationBackup(backup);
      throw error;
    }
  }

  async #assertLayout() {
    await assertManagedDirectory(this.project.rootPath, { label: 'Registered project root' });
    await assertManagedDirectory(this.feedbackDir, { label: 'Project feedback directory' });
    await assertManagedDirectory(this.attachmentsDir, { label: 'Attachment directory' });
    await assertManagedDirectory(this.backupsDir, { label: 'Backup directory' });
    await assertManagedDirectory(this.exportsDir, { label: 'Export directory' });
    await assertManagedFile(path.join(this.feedbackDir, 'project.json'), { label: 'Project identity', root: this.feedbackDir });
    await assertDatabaseBoundary(this.dbPath, this.feedbackDir, 'Project database');
  }

  // An in-flight promotion still needs to audit a refusal or dispatched result
  // when deactivation removes this connection from the server's active stores.
  async withOpenConnection(operation) {
    this.#openOperations++;
    try { return await operation(); }
    finally {
      this.#openOperations--;
      if (this.#closeRequested && this.#openOperations === 0) this.close();
    }
  }

  close() {
    this.#closeRequested = this.#openOperations > 0;
    if (this.#closeRequested) return;
    this.db?.close();
    this.db = null;
  }

  #currentSchemaVersion() {
    return strictSchemaVersion(this.db, PROJECT_SCHEMA_VERSION, 'Project database');
  }

  #createSchema(db) {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        objective TEXT,
        status TEXT NOT NULL CHECK(status IN ('active','completed','abandoned')),
        started_at TEXT NOT NULL,
        ended_at TEXT,
        app_version TEXT,
        branch TEXT,
        commit_sha TEXT,
        route TEXT,
        viewport_json TEXT NOT NULL DEFAULT '{}',
        environment_json TEXT NOT NULL DEFAULT '{}',
        workspace_ref_json TEXT NOT NULL DEFAULT '{}',
        annotation_count INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS annotations (
        id TEXT PRIMARY KEY,
        session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        kind TEXT NOT NULL CHECK(kind IN ('bug','improvement','question','note')),
        status TEXT NOT NULL CHECK(status IN ('captured','reviewed','resolved','verified','dismissed','stale')),
        priority TEXT NOT NULL CHECK(priority IN ('none','low','medium','high','critical')),
        title TEXT NOT NULL,
        observation TEXT NOT NULL,
        desired_outcome TEXT,
        why_it_matters TEXT,
        constraints_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        route TEXT,
        anchor_health TEXT NOT NULL DEFAULT 'unknown' CHECK(anchor_health IN ('unknown','resolved','ambiguous','stale','manual')),
        environment_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        resolved_at TEXT,
        verified_at TEXT,
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS anchors (
        id TEXT PRIMARY KEY,
        annotation_id TEXT NOT NULL UNIQUE REFERENCES annotations(id) ON DELETE CASCADE,
        anchor_type TEXT NOT NULL CHECK(anchor_type IN ('element','region','page','workflow','code','project','workspace')),
        stable_id TEXT,
        role TEXT,
        accessible_name TEXT,
        text_excerpt TEXT,
        css_selector TEXT,
        dom_fingerprint TEXT,
        tag_name TEXT,
        attributes_json TEXT NOT NULL DEFAULT '{}',
        rect_json TEXT NOT NULL DEFAULT '{}',
        parent_context TEXT,
        component_hint TEXT,
        route TEXT,
        health TEXT NOT NULL DEFAULT 'unknown' CHECK(health IN ('unknown','resolved','ambiguous','stale','manual')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        application_anchor TEXT,
        text_fingerprint TEXT,
        attribute_fingerprint TEXT
      );
      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        annotation_id TEXT NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        body TEXT NOT NULL,
        author TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        annotation_id TEXT NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        media_type TEXT NOT NULL,
        byte_length INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS promotions (
        id TEXT PRIMARY KEY,
        annotation_id TEXT NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
        destination TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('previewed','promoted','failed','external_closed','external_missing')),
        external_ref TEXT,
        preview_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS anchor_history (
        id TEXT PRIMARY KEY,
        annotation_id TEXT NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
        prior_anchor_id TEXT NOT NULL,
        anchor_type TEXT NOT NULL,
        stable_id TEXT,
        role TEXT,
        accessible_name TEXT,
        text_excerpt TEXT,
        css_selector TEXT,
        dom_fingerprint TEXT,
        tag_name TEXT,
        attributes_json TEXT NOT NULL DEFAULT '{}',
        rect_json TEXT NOT NULL DEFAULT '{}',
        parent_context TEXT,
        component_hint TEXT,
        route TEXT,
        health TEXT NOT NULL,
        prior_revision INTEGER NOT NULL,
        replacement_reason TEXT NOT NULL,
        replacement_source TEXT NOT NULL,
        resolution_state TEXT NOT NULL CHECK(resolution_state IN ('unknown','resolved','ambiguous','stale','manual')),
        created_at TEXT NOT NULL,
        replaced_at TEXT NOT NULL,
        application_anchor TEXT,
        text_fingerprint TEXT,
        attribute_fingerprint TEXT
      );
      CREATE TABLE IF NOT EXISTS resolution_attempts (
        id TEXT PRIMARY KEY,
        annotation_id TEXT NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
        anchor_revision INTEGER NOT NULL,
        route TEXT,
        build_context_json TEXT NOT NULL DEFAULT '{}',
        strategies_json TEXT NOT NULL DEFAULT '[]',
        candidates_json TEXT NOT NULL DEFAULT '[]',
        score_components_json TEXT NOT NULL DEFAULT '{}',
        state TEXT NOT NULL CHECK(state IN ('resolved','ambiguous','stale','manual')),
        selected_candidate_json TEXT,
        reason_codes_json TEXT NOT NULL DEFAULT '[]',
        decision_digest TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS annotation_relations (
        id TEXT PRIMARY KEY,
        relation_type TEXT NOT NULL CHECK(relation_type IN ('merge_source','split_child','import_remap')),
        source_annotation_id TEXT NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
        target_annotation_id TEXT NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL,
        provenance_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS operation_receipts (
        id TEXT PRIMARY KEY,
        operation_type TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS verification_history (
        id TEXT PRIMARY KEY,
        annotation_id TEXT NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
        result TEXT NOT NULL CHECK(result IN ('verified','still_failing','partial','not_applicable')),
        note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE RESTRICT,
        annotation_revision INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attachment_controls (
        attachment_id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
        review_excluded INTEGER NOT NULL DEFAULT 0 CHECK(review_excluded IN (0,1)),
        export_excluded INTEGER NOT NULL DEFAULT 0 CHECK(export_excluded IN (0,1)),
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_annotations_status_updated ON annotations(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_annotations_session ON annotations(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_notes_annotation ON notes(annotation_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_events_entity ON events(entity_type, entity_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_anchor_history_annotation ON anchor_history(annotation_id, replaced_at DESC);
      CREATE INDEX IF NOT EXISTS idx_resolution_attempts_annotation ON resolution_attempts(annotation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_annotation_relations_source ON annotation_relations(source_annotation_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_annotation_relations_target ON annotation_relations(target_annotation_id, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_operation_receipts_key ON operation_receipts(operation_type, idempotency_key);
      CREATE INDEX IF NOT EXISTS idx_verification_history_annotation ON verification_history(annotation_id, created_at DESC);
      INSERT INTO schema_meta(key, value) VALUES('schema_version', '${PROJECT_SCHEMA_VERSION}');
      COMMIT;
    `);
  }

  static async inspect(project) {
    const store = new ProjectStore(project);
    await assertManagedDirectory(project.rootPath, { label: 'Registered project root' });
    await assertManagedDirectory(store.feedbackDir, { label: 'Project feedback directory' });
    const identity = await readProjectIdentity(path.join(store.feedbackDir, 'project.json'), { root: store.feedbackDir });
    assertIdentityMatches(identity, project);
    for (const [directory, label] of [
      [store.attachmentsDir, 'Attachment directory'], [store.backupsDir, 'Backup directory'], [store.exportsDir, 'Export directory'],
    ]) await assertManagedDirectory(directory, { label });
    const boundary = await assertDatabaseBoundary(store.dbPath, store.feedbackDir, 'Project database');
    if (!boundary.database) throw storageError('Project database is missing.');
    return inspectSqliteReadOnly(store.dbPath, {
      label: 'Project database', supportedVersion: PROJECT_SCHEMA_VERSION, schema: PROJECT_SCHEMA,
    });
  }

  #transaction(callback) {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = callback();
      this.db.exec('COMMIT;');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  #event(entityType, entityId, eventType, payload = {}) {
    this.db.prepare(`INSERT INTO events(id, entity_type, entity_id, event_type, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(randomId('event'), entityType, entityId, eventType, jsonText(payload), nowIso());
  }

  stats() {
    const total = Number(this.db.prepare('SELECT COUNT(*) AS count FROM annotations').get().count);
    const statusRows = this.db.prepare('SELECT status, COUNT(*) AS count FROM annotations GROUP BY status').all();
    const kindRows = this.db.prepare('SELECT kind, COUNT(*) AS count FROM annotations GROUP BY kind').all();
    const priorityRows = this.db.prepare("SELECT priority, COUNT(*) AS count FROM annotations WHERE status NOT IN ('verified','dismissed') GROUP BY priority").all();
    const sessions = Number(this.db.prepare('SELECT COUNT(*) AS count FROM sessions').get().count);
    const activeSessions = Number(this.db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE status = 'active'").get().count);
    return {
      total,
      sessions,
      activeSessions,
      byStatus: Object.fromEntries(statusRows.map((row) => [row.status, Number(row.count)])),
      byKind: Object.fromEntries(kindRows.map((row) => [row.kind, Number(row.count)])),
      byPriority: Object.fromEntries(priorityRows.map((row) => [row.priority, Number(row.count)])),
      pendingReview: Number(this.db.prepare("SELECT COUNT(*) AS count FROM annotations WHERE status = 'captured'").get().count),
      pendingVerification: Number(this.db.prepare("SELECT COUNT(*) AS count FROM annotations WHERE status = 'resolved'").get().count),
      staleAnchors: Number(this.db.prepare("SELECT COUNT(*) AS count FROM annotations WHERE anchor_health IN ('stale','ambiguous')").get().count),
    };
  }

  listActivity(limit = 30) {
    return this.db.prepare('SELECT * FROM events ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit).map(rowToEvent);
  }

  #captureOwnedId(prefix, requestId) {
    const value = String(requestId || '');
    if (!/^[a-zA-Z0-9_-]{16,100}$/.test(value)) throw badRequest('Capture request identifier is invalid.', 'INVALID_CAPTURE_REQUEST_ID');
    return `${prefix}_${sha256(Buffer.from(`${this.project.id}\0${value}`)).slice(0, 32)}`;
  }

  captureSessionId(requestId) {
    return this.#captureOwnedId('session', requestId);
  }

  captureAnnotationId(requestId) {
    return this.#captureOwnedId('ann', requestId);
  }

  createSession(input = {}) {
    const normalized = normalizeSessionInput(input);
    const sessionRequestId = input.captureSessionRequestId === undefined ? null : String(input.captureSessionRequestId);
    const id = sessionRequestId ? this.captureSessionId(sessionRequestId) : randomId('session');
    const existing = sessionRequestId ? this.getSession(id) : null;
    if (existing) return existing;
    const timestamp = nowIso();
    this.#transaction(() => {
      this.db.prepare(`INSERT INTO sessions(
        id, objective, status, started_at, app_version, branch, commit_sha, route,
        viewport_json, environment_json, workspace_ref_json, annotation_count, revision
      ) VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, 0, 1)`).run(
        id,
        normalized.objective,
        timestamp,
        normalized.appVersion,
        normalized.branch,
        normalized.commitSha,
        normalized.route,
        jsonText(normalized.viewport),
        jsonText(normalized.environment),
        jsonText(normalized.workspaceRef),
      );
      this.#event('session', id, 'session.created', { objective: normalized.objective, captureSessionRequestId: sessionRequestId });
    });
    return this.getSession(id);
  }

  listSessions({ status = null, limit = 100, offset = 0 } = {}) {
    const params = [];
    const where = [];
    if (status) {
      where.push('status = ?');
      params.push(status);
    }
    params.push(limit, offset);
    const rows = this.db.prepare(`SELECT * FROM sessions ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY started_at DESC, rowid DESC LIMIT ? OFFSET ?`).all(...params);
    return rows.map(rowToSession);
  }

  getSession(id) {
    return rowToSession(this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id));
  }

  completeSession(id, { status = 'completed' } = {}) {
    if (!['completed', 'abandoned'].includes(status)) throw badRequest('Invalid session completion status.', 'INVALID_SESSION_STATUS');
    const current = this.getSession(id);
    if (!current) throw notFound('Session not found.', 'SESSION_NOT_FOUND');
    if (current.status !== 'active') {
      if (current.status === status) return current;
      throw conflict('A terminal session cannot change to a different terminal state.', 'SESSION_TERMINAL');
    }
    this.#transaction(() => {
      this.db.prepare('UPDATE sessions SET status = ?, ended_at = ?, revision = revision + 1 WHERE id = ?').run(status, nowIso(), id);
      this.#event('session', id, `session.${status}`, {});
    });
    return this.getSession(id);
  }

  #insertNormalizedAnnotation(normalized, id, timestamp, captureRequestId = null) {
    const anchorId = randomId('anchor');
    this.db.prepare(`INSERT INTO annotations(
      id, session_id, kind, status, priority, title, observation, desired_outcome, why_it_matters,
      constraints_json, tags_json, route, anchor_health, environment_json, created_at, updated_at,
      resolved_at, verified_at, revision
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1)`).run(
      id, normalized.sessionId, normalized.kind, normalized.status, normalized.priority, normalized.title,
      normalized.observation, normalized.desiredOutcome, normalized.whyItMatters, jsonText(normalized.constraints),
      jsonText(normalized.tags), normalized.route, normalized.anchorHealth, jsonText(normalized.environment),
      timestamp, timestamp, normalized.status === 'resolved' ? timestamp : null,
    );
    const anchor = normalized.anchor;
    this.db.prepare(`INSERT INTO anchors(
      id, annotation_id, anchor_type, stable_id, role, accessible_name, text_excerpt, css_selector,
      dom_fingerprint, tag_name, attributes_json, rect_json, parent_context, component_hint, route,
      health, created_at, updated_at, revision, application_anchor, text_fingerprint, attribute_fingerprint
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`).run(
      anchorId, id, anchor.anchorType, anchor.stableId, anchor.role, anchor.accessibleName, anchor.textExcerpt,
      anchor.cssSelector, anchor.domFingerprint, anchor.tagName, jsonText(anchor.attributes), jsonText(anchor.rect),
      anchor.parentContext, anchor.componentHint, anchor.route, anchor.health, timestamp, timestamp,
      anchor.applicationAnchor, anchor.textFingerprint, anchor.attributeFingerprint,
    );
    if (normalized.sessionId) {
      this.db.prepare('UPDATE sessions SET annotation_count = annotation_count + 1, revision = revision + 1 WHERE id = ?').run(normalized.sessionId);
    }
    this.#event('annotation', id, 'annotation.created', {
      displayId: displayAnnotationId(id), kind: normalized.kind, status: normalized.status,
      title: normalized.title, captureRequestId,
    });
  }

  createAnnotation(input = {}) {
    const normalized = normalizeAnnotationInput(input);
    if (normalized.status === 'verified') throw storageError('Annotations may enter verified only through owner verification.');
    const captureRequestId = input.captureRequestId === undefined ? null : String(input.captureRequestId);
    if (captureRequestId && !/^[a-zA-Z0-9_-]{16,100}$/.test(captureRequestId)) {
      throw badRequest('captureRequestId must be a bounded opaque identifier.', 'INVALID_CAPTURE_REQUEST_ID');
    }
    const id = captureRequestId ? this.captureAnnotationId(captureRequestId) : randomId('ann');
    const existingCapture = captureRequestId ? this.getAnnotation(id) : null;
    if (existingCapture) return existingCapture;
    if (normalized.sessionId) {
      const session = this.getSession(normalized.sessionId);
      if (!session) throw notFound('Session not found.', 'SESSION_NOT_FOUND');
      if (session.status !== 'active') throw conflict('Annotations cannot be captured into a terminal session.', 'SESSION_TERMINAL');
    }
    const timestamp = nowIso();
    this.#transaction(() => {
      this.#insertNormalizedAnnotation(normalized, id, timestamp, captureRequestId);
    });
    return this.getAnnotation(id);
  }

  listAnnotations({ status = null, kind = null, priority = null, anchorHealth = null, sessionId = null, query = null, limit = 100, offset = 0 } = {}) {
    const clauses = [];
    const params = [];
    if (status) {
      const statuses = String(status).split(',').map((value) => value.trim()).filter(Boolean);
      if (statuses.length) {
        clauses.push(`status IN (${statuses.map(() => '?').join(',')})`);
        params.push(...statuses);
      }
    }
    if (kind) {
      clauses.push('kind = ?');
      params.push(kind);
    }
    if (priority) {
      clauses.push('priority = ?');
      params.push(priority);
    }
    if (anchorHealth) {
      const health = String(anchorHealth).split(',').map((value) => value.trim()).filter(Boolean);
      if (health.length) {
        clauses.push(`anchor_health IN (${health.map(() => '?').join(',')})`);
        params.push(...health);
      }
    }
    if (sessionId) {
      clauses.push('session_id = ?');
      params.push(sessionId);
    }
    if (query) {
      clauses.push('(title LIKE ? OR observation LIKE ? OR desired_outcome LIKE ? OR tags_json LIKE ?)');
      const pattern = `%${String(query).slice(0, 200)}%`;
      params.push(pattern, pattern, pattern, pattern);
    }
    params.push(limit, offset);
    const rows = this.db.prepare(`SELECT * FROM annotations ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
      ORDER BY CASE priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END,
      updated_at DESC, rowid DESC LIMIT ? OFFSET ?`).all(...params);
    return rows.map(rowToAnnotation);
  }

  getAnnotation(id) {
    const annotation = rowToAnnotation(this.db.prepare('SELECT * FROM annotations WHERE id = ?').get(id));
    if (!annotation) return null;
    const anchor = rowToAnchor(this.db.prepare('SELECT * FROM anchors WHERE annotation_id = ?').get(id));
    const notes = this.db.prepare('SELECT * FROM notes WHERE annotation_id = ? ORDER BY created_at ASC, rowid ASC').all(id).map(rowToNote);
    const attachments = this.db.prepare('SELECT * FROM attachments WHERE annotation_id = ? ORDER BY created_at ASC, rowid ASC').all(id).map(rowToAttachment);
    const promotions = this.db.prepare('SELECT * FROM promotions WHERE annotation_id = ? ORDER BY created_at ASC, rowid ASC').all(id).map(rowToPromotion);
    const events = this.db.prepare("SELECT * FROM events WHERE entity_type = 'annotation' AND entity_id = ? ORDER BY created_at ASC, rowid ASC").all(id).map(rowToEvent);
    const anchorHistory = this.listAnchorHistory(id);
    const resolutionHistory = this.listResolutionHistory(id);
    const verificationHistory = this.listVerificationHistory(id);
    const relations = this.db.prepare(`SELECT * FROM annotation_relations
      WHERE source_annotation_id = ? OR target_annotation_id = ? ORDER BY created_at ASC, rowid ASC`).all(id, id).map(rowToRelation);
    const attachmentControls = this.db.prepare(`SELECT attachment_id, review_excluded, export_excluded, updated_at, revision
      FROM attachment_controls WHERE attachment_id IN (SELECT id FROM attachments WHERE annotation_id = ?)
      ORDER BY attachment_id`).all(id).map((row) => ({
      attachmentId: row.attachment_id, reviewExcluded: bool(row.review_excluded), exportExcluded: bool(row.export_excluded),
      updatedAt: row.updated_at, revision: Number(row.revision),
    }));
    return { ...annotation, anchor, anchorHistory, resolutionHistory, verificationHistory, relations, notes, attachments, attachmentControls, promotions, events };
  }

  updateAnnotation(id, input = {}) {
    const patch = normalizeAnnotationPatch(input);
    const current = this.getAnnotation(id);
    if (!current) throw notFound('Annotation not found.');
    if (patch.expectedRevision && current.revision !== patch.expectedRevision) {
      throw conflict(`Annotation changed since revision ${patch.expectedRevision}; current revision is ${current.revision}.`);
    }
    if (patch.status === 'verified' && current.status !== 'verified') throw storageError('Only owner verification may enter verified.');

    const columnMap = {
      kind: 'kind', status: 'status', priority: 'priority', title: 'title', observation: 'observation',
      desiredOutcome: 'desired_outcome', whyItMatters: 'why_it_matters', constraints: 'constraints_json',
      tags: 'tags_json', route: 'route', anchorHealth: 'anchor_health', environment: 'environment_json',
    };
    const currentValues = {
      kind: current.kind, status: current.status, priority: current.priority, title: current.title, observation: current.observation,
      desiredOutcome: current.desiredOutcome, whyItMatters: current.whyItMatters, constraints: current.constraints,
      tags: current.tags, route: current.route, anchorHealth: current.anchorHealth, environment: current.environment,
    };
    const changedKeys = Object.keys(patch).filter((key) => key !== 'expectedRevision' && stableStringify(currentValues[key]) !== stableStringify(patch[key]));
    if (!changedKeys.length) return current;
    if (current.status === 'verified' && changedKeys.every((key) => key === 'status')) {
      throw conflict('A verified annotation may leave verified only through material invalidation or dedicated reopen.', 'VERIFIED_EXIT_REQUIRES_REOPEN');
    }
    const protectedStatus = ['resolved', 'verified', 'dismissed'].includes(current.status);
    const materialChanged = changedKeys.some((key) => key !== 'status');
    const invalidatesReview = protectedStatus && materialChanged;
    const nextStatus = invalidatesReview ? 'reviewed' : (patch.status ?? current.status);
    const fields = [];
    const values = [];
    for (const key of changedKeys) {
      if (key === 'status') continue;
      fields.push(`${columnMap[key]} = ?`);
      values.push(['constraints', 'tags', 'environment'].includes(key) ? jsonText(patch[key]) : patch[key]);
    }
    if (nextStatus !== current.status || changedKeys.includes('status') || invalidatesReview) {
      fields.push('status = ?');
      values.push(nextStatus);
    }
    const timestamp = nowIso();
    if (invalidatesReview || (changedKeys.includes('status') && nextStatus !== 'resolved')) {
      fields.push('resolved_at = NULL', 'verified_at = NULL');
    } else if (changedKeys.includes('status') && nextStatus === 'resolved') {
      fields.push('resolved_at = ?', 'verified_at = NULL');
      values.push(timestamp);
    }
    fields.push('updated_at = ?', 'revision = revision + 1');
    values.push(timestamp);
    values.push(id);

    this.#transaction(() => {
      this.db.prepare(`UPDATE annotations SET ${fields.join(', ')} WHERE id = ?`).run(...values);
      this.#event('annotation', id, 'annotation.updated', { changed: changedKeys, invalidatedReview: invalidatesReview });
    });
    return this.getAnnotation(id);
  }

  #recordAnchorHistory(annotationId, anchor, { reason, source, resolutionState, replacedAt }) {
    this.db.prepare(`INSERT INTO anchor_history(
      id, annotation_id, prior_anchor_id, anchor_type, stable_id, role, accessible_name, text_excerpt,
      css_selector, dom_fingerprint, tag_name, attributes_json, rect_json, parent_context, component_hint,
      route, health, prior_revision, replacement_reason, replacement_source, resolution_state,
      created_at, replaced_at, application_anchor, text_fingerprint, attribute_fingerprint
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      randomId('anchor_history'), annotationId, anchor.id, anchor.anchorType, anchor.stableId, anchor.role,
      anchor.accessibleName, anchor.textExcerpt, anchor.cssSelector, anchor.domFingerprint, anchor.tagName,
      jsonText(anchor.attributes), jsonText(anchor.rect), anchor.parentContext, anchor.componentHint, anchor.route,
      anchor.health, anchor.revision, reason, source, resolutionState, anchor.createdAt, replacedAt,
      anchor.applicationAnchor, anchor.textFingerprint, anchor.attributeFingerprint,
    );
  }

  listAnchorHistory(annotationId, { limit = 200 } = {}) {
    return this.db.prepare(`SELECT * FROM anchor_history WHERE annotation_id = ?
      ORDER BY replaced_at DESC, rowid DESC LIMIT ?`).all(annotationId, limit).map(rowToAnchorHistory);
  }

  listResolutionHistory(annotationId, { limit = 200 } = {}) {
    return this.db.prepare(`SELECT * FROM resolution_attempts WHERE annotation_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(annotationId, limit).map(rowToResolutionAttempt);
  }

  resolveAnnotationAnchor(annotationId, input = {}) {
    const current = this.getAnnotation(annotationId);
    if (!current) throw notFound('Annotation not found.');
    const expectedAnchorRevision = Number(input.expectedAnchorRevision ?? current.anchor.revision);
    if (!Number.isInteger(expectedAnchorRevision) || expectedAnchorRevision < 1) throw badRequest('expectedAnchorRevision must be a positive integer.');
    if (expectedAnchorRevision !== current.anchor.revision) throw conflict('Anchor changed before resolution completed.', 'ANCHOR_REVISION_CONFLICT');
    const buildContext = input.buildContext === undefined ? {} : input.buildContext;
    if (!buildContext || typeof buildContext !== 'object' || Array.isArray(buildContext) || stableStringify(buildContext).length > 20_000) {
      throw badRequest('buildContext must be a bounded object.', 'VALIDATION_ERROR');
    }
    const decision = resolveAnchor(current.anchor, input.candidates || [], {
      route: input.route || current.route, anchorRevision: current.anchor.revision,
    });
    const id = randomId('resolution');
    const timestamp = nowIso();
    this.#transaction(() => {
      this.db.prepare(`INSERT INTO resolution_attempts(
        id, annotation_id, anchor_revision, route, build_context_json, strategies_json, candidates_json,
        score_components_json, state, selected_candidate_json, reason_codes_json, decision_digest, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, annotationId, current.anchor.revision, input.route || current.route, jsonText(buildContext),
        jsonText(decision.attemptedStrategies), jsonText(decision.candidates), jsonText(decision.scoreComponents),
        decision.state, decision.selectedCandidate ? jsonText(decision.selectedCandidate) : null,
        jsonText(decision.reasonCodes), decision.decisionDigest, timestamp,
      );
      this.db.prepare('UPDATE anchors SET health = ?, updated_at = ? WHERE annotation_id = ?').run(decision.state, timestamp, annotationId);
      this.db.prepare('UPDATE annotations SET anchor_health = ?, updated_at = ? WHERE id = ?').run(decision.state, timestamp, annotationId);
      this.#event('annotation', annotationId, 'annotation.anchor_resolved', {
        resolutionAttemptId: id, anchorRevision: current.anchor.revision, state: decision.state,
        reasonCodes: decision.reasonCodes, decisionDigest: decision.decisionDigest,
      });
    });
    return rowToResolutionAttempt(this.db.prepare('SELECT * FROM resolution_attempts WHERE id = ?').get(id));
  }

  updateAnchor(annotationId, input = {}) {
    const current = this.getAnnotation(annotationId);
    if (!current) throw notFound('Annotation not found.');
    if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== current.revision) {
      throw conflict('Annotation changed before re-anchoring.', 'ANNOTATION_REVISION_CONFLICT');
    }
    if (input.expectedAnchorRevision !== undefined && Number(input.expectedAnchorRevision) !== current.anchor.revision) {
      throw conflict('Anchor changed before re-anchoring.', 'ANCHOR_REVISION_CONFLICT');
    }
    const anchor = normalizeAnchor(input, current.route);
    const comparable = {
      anchorType: anchor.anchorType, stableId: anchor.stableId, role: anchor.role, accessibleName: anchor.accessibleName,
      textExcerpt: anchor.textExcerpt, cssSelector: anchor.cssSelector, domFingerprint: anchor.domFingerprint,
      tagName: anchor.tagName, attributes: anchor.attributes, rect: anchor.rect, parentContext: anchor.parentContext,
      componentHint: anchor.componentHint, route: anchor.route, health: anchor.health,
      applicationAnchor: anchor.applicationAnchor, textFingerprint: anchor.textFingerprint,
      attributeFingerprint: anchor.attributeFingerprint,
    };
    const existing = { ...current.anchor };
    delete existing.id; delete existing.annotationId; delete existing.createdAt; delete existing.updatedAt; delete existing.revision;
    if (stableStringify(existing) === stableStringify(comparable)) return current;
    const timestamp = nowIso();
    const invalidatesReview = ['resolved', 'verified', 'dismissed', 'stale'].includes(current.status);
    const replacementReason = String(input.replacementReason || 'manual_reanchor').trim();
    const replacementSource = String(input.replacementSource || 'owner').trim();
    if (!replacementReason || replacementReason.length > 500 || !replacementSource || replacementSource.length > 200) {
      throw badRequest('Re-anchor reason and source must be bounded text.', 'VALIDATION_ERROR');
    }
    this.#transaction(() => {
      this.#recordAnchorHistory(annotationId, current.anchor, {
        reason: replacementReason, source: replacementSource,
        resolutionState: current.anchor.health || current.anchorHealth || 'unknown', replacedAt: timestamp,
      });
      this.db.prepare(`UPDATE anchors SET
        anchor_type = ?, stable_id = ?, role = ?, accessible_name = ?, text_excerpt = ?, css_selector = ?,
        dom_fingerprint = ?, tag_name = ?, attributes_json = ?, rect_json = ?, parent_context = ?, component_hint = ?,
        route = ?, health = ?, application_anchor = ?, text_fingerprint = ?, attribute_fingerprint = ?,
        updated_at = ?, revision = revision + 1
        WHERE annotation_id = ?`).run(
        anchor.anchorType,
        anchor.stableId,
        anchor.role,
        anchor.accessibleName,
        anchor.textExcerpt,
        anchor.cssSelector,
        anchor.domFingerprint,
        anchor.tagName,
        jsonText(anchor.attributes),
        jsonText(anchor.rect),
        anchor.parentContext,
        anchor.componentHint,
        anchor.route,
        anchor.health,
        anchor.applicationAnchor,
        anchor.textFingerprint,
        anchor.attributeFingerprint,
        timestamp,
        annotationId,
      );
      this.db.prepare(`UPDATE annotations SET anchor_health = ?, status = ?, resolved_at = ?, verified_at = ?, updated_at = ?, revision = revision + 1 WHERE id = ?`).run(
        anchor.health, invalidatesReview ? 'reviewed' : current.status, invalidatesReview ? null : current.resolvedAt,
        null, timestamp, annotationId,
      );
      this.#event('annotation', annotationId, 'annotation.reanchored', { anchorType: anchor.anchorType, health: anchor.health, invalidatedReview: invalidatesReview });
      const manualDecision = {
        state: 'manual', anchorRevision: current.anchor.revision + 1, routeMatch: null,
        attemptedStrategies: ['manual-reanchor'], reasonCodes: ['OWNER_CONFIRMED_REANCHOR'], candidates: [],
        selectedCandidate: null, confidence: null, scoreComponents: {},
      };
      const decisionDigest = `sha256:${sha256(Buffer.from(stableStringify(manualDecision)))}`;
      this.db.prepare(`INSERT INTO resolution_attempts(
        id, annotation_id, anchor_revision, route, build_context_json, strategies_json, candidates_json,
        score_components_json, state, selected_candidate_json, reason_codes_json, decision_digest, created_at
      ) VALUES (?, ?, ?, ?, '{}', ?, '[]', '{}', 'manual', NULL, ?, ?, ?)`).run(
        randomId('resolution'), annotationId, current.anchor.revision + 1, anchor.route,
        jsonText(manualDecision.attemptedStrategies), jsonText(manualDecision.reasonCodes), decisionDigest, timestamp,
      );
    });
    return this.getAnnotation(annotationId);
  }

  reanchorPreview(annotationId, input = {}) {
    const current = this.getAnnotation(annotationId);
    if (!current) throw notFound('Annotation not found.');
    const proposedAnchor = normalizeAnchor(input.anchor || input, current.route);
    const preview = {
      annotationId, annotationRevision: current.revision, anchorRevision: current.anchor.revision,
      oldAnchor: current.anchor, proposedAnchor,
      lifecycleEffect: ['resolved', 'verified', 'dismissed', 'stale'].includes(current.status) ? { from: current.status, to: 'reviewed' } : { from: current.status, to: current.status },
      replacementReason: String(input.replacementReason || 'manual_reanchor').trim(),
      replacementSource: String(input.replacementSource || 'owner').trim(),
    };
    return { ...preview, previewDigest: `sha256:${sha256(Buffer.from(stableStringify(preview)))}` };
  }

  reanchorApply(annotationId, input = {}) {
    const preview = this.reanchorPreview(annotationId, input);
    if (!input.previewDigest || input.previewDigest !== preview.previewDigest) {
      throw conflict('Re-anchor confirmation no longer matches the current annotation and anchor.', 'PREVIEW_STALE');
    }
    return this.updateAnchor(annotationId, {
      ...preview.proposedAnchor,
      expectedRevision: preview.annotationRevision,
      expectedAnchorRevision: preview.anchorRevision,
      replacementReason: preview.replacementReason,
      replacementSource: preview.replacementSource,
    });
  }

  #operationKey(value) {
    const key = String(value || '').trim();
    if (!/^[a-zA-Z0-9_.:-]{16,160}$/.test(key)) throw badRequest('idempotencyKey must be a bounded opaque identifier.', 'INVALID_IDEMPOTENCY_KEY');
    return key;
  }

  #existingReceipt(operationType, idempotencyKey, requestDigest) {
    const row = this.db.prepare('SELECT * FROM operation_receipts WHERE operation_type = ? AND idempotency_key = ?').get(operationType, idempotencyKey);
    if (!row) return null;
    if (row.request_digest !== requestDigest) throw conflict('Idempotency key was already used for another request.', 'IDEMPOTENCY_CONFLICT');
    return parseJson(row.result_json, {});
  }

  #insertReceipt(operationType, idempotencyKey, requestDigest, result, timestamp) {
    this.db.prepare(`INSERT INTO operation_receipts(id, operation_type, idempotency_key, request_digest, result_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(randomId('receipt'), operationType, idempotencyKey, requestDigest, jsonText(result), timestamp);
  }

  mergePreview(input = {}) {
    if (!Array.isArray(input.annotationIds)) throw badRequest('annotationIds must be an array.', 'VALIDATION_ERROR');
    const ids = [...new Set(input.annotationIds.map(String))].sort();
    if (ids.length < 2 || ids.length > 20) throw badRequest('Merge requires between 2 and 20 distinct annotations.', 'VALIDATION_ERROR');
    const canonicalId = String(input.canonicalId || ids[0]);
    if (!ids.includes(canonicalId)) throw badRequest('canonicalId must be one of annotationIds.', 'VALIDATION_ERROR');
    const annotations = ids.map((id) => this.getAnnotation(id));
    if (annotations.some((item) => !item)) throw notFound('One or more annotations were not found.');
    const canonical = annotations.find((item) => item.id === canonicalId);
    const trust = (status) => ({ captured: 0, reviewed: 1, stale: 1, dismissed: 1, resolved: 2, verified: 3 }[status] ?? 0);
    const lowest = Math.min(...annotations.map((item) => trust(item.status)));
    const nextStatus = lowest === 0 ? 'captured' : lowest === 1 ? 'reviewed' : 'resolved';
    const combined = {
      title: canonical.title,
      observation: annotations.map((item) => `[${item.displayId}] ${item.observation}`).join('\n\n'),
      desiredOutcome: canonical.desiredOutcome,
      whyItMatters: canonical.whyItMatters,
      constraints: [...new Set(annotations.flatMap((item) => item.constraints))].sort(),
      tags: [...new Set(annotations.flatMap((item) => item.tags))].sort(),
      status: nextStatus,
    };
    const preview = {
      operation: 'merge', canonicalId, sourceIds: ids,
      revisions: Object.fromEntries(annotations.map((item) => [item.id, item.revision])),
      combined,
      sources: annotations.map((item) => ({
        id: item.id, displayId: item.displayId, status: item.status, anchor: item.anchor,
        notes: item.notes.map((note) => ({ id: note.id, category: note.category, author: note.author })),
        attachments: item.attachments.map((attachment) => ({ id: attachment.id, filename: attachment.filename, sha256: attachment.sha256 })),
      })),
      lifecycleRule: 'least-trusted-source-no-automatic-verification',
    };
    return { ...preview, previewDigest: `sha256:${sha256(Buffer.from(stableStringify(preview)))}` };
  }

  mergeApply(input = {}) {
    const idempotencyKey = this.#operationKey(input.idempotencyKey);
    const replay = this.#existingReceipt('merge', idempotencyKey, input.previewDigest);
    if (replay) return replay;
    const preview = this.mergePreview(input);
    if (input.previewDigest !== preview.previewDigest) throw conflict('Merge confirmation no longer matches current source records.', 'PREVIEW_STALE');
    const requestDigest = preview.previewDigest;
    const operationId = randomId('merge');
    const timestamp = nowIso();
    const result = { operationId, canonicalId: preview.canonicalId, sourceIds: preview.sourceIds, previewDigest: requestDigest };
    this.#transaction(() => {
      const values = preview.combined;
      this.db.prepare(`UPDATE annotations SET title = ?, observation = ?, desired_outcome = ?, why_it_matters = ?,
        constraints_json = ?, tags_json = ?, status = ?, resolved_at = ?, verified_at = NULL,
        updated_at = ?, revision = revision + 1 WHERE id = ?`).run(
        values.title, values.observation, values.desiredOutcome, values.whyItMatters, jsonText(values.constraints),
        jsonText(values.tags), values.status, values.status === 'resolved' ? timestamp : null, timestamp, preview.canonicalId,
      );
      for (const sourceId of preview.sourceIds.filter((id) => id !== preview.canonicalId)) {
        this.db.prepare(`INSERT INTO annotation_relations(
          id, relation_type, source_annotation_id, target_annotation_id, operation_id, provenance_json, created_at
        ) VALUES (?, 'merge_source', ?, ?, ?, ?, ?)`).run(
          randomId('relation'), sourceId, preview.canonicalId, operationId,
          jsonText({ sourceRevision: preview.revisions[sourceId], canonicalRevision: preview.revisions[preview.canonicalId], attachmentPolicy: 'source-retained' }), timestamp,
        );
        this.#event('annotation', sourceId, 'annotation.merge_source_preserved', { operationId, canonicalId: preview.canonicalId });
      }
      this.#event('annotation', preview.canonicalId, 'annotation.merge_applied', { operationId, sourceIds: preview.sourceIds, lifecycleRule: preview.lifecycleRule });
      this.#insertReceipt('merge', idempotencyKey, requestDigest, result, timestamp);
    });
    return result;
  }

  splitPreview(annotationId, input = {}) {
    const source = this.getAnnotation(annotationId);
    if (!source) throw notFound('Annotation not found.');
    if (!Array.isArray(input.children) || input.children.length < 1 || input.children.length > 10) {
      throw badRequest('Split requires between 1 and 10 preview children.', 'VALIDATION_ERROR');
    }
    const children = input.children.map((child, index) => {
      if (!child || typeof child !== 'object' || Array.isArray(child)) throw badRequest(`children[${index}] must be an object.`, 'VALIDATION_ERROR');
      const anchorPolicy = child.anchorPolicy || 'copied-current';
      if (!['copied-current', 'page-fallback', 'owner-selected'].includes(anchorPolicy)) throw badRequest('Invalid split anchor policy.', 'VALIDATION_ERROR');
      const anchor = anchorPolicy === 'page-fallback'
        ? { anchorType: 'page', route: source.route, health: 'unknown' }
        : anchorPolicy === 'owner-selected'
          ? child.anchor
          : { ...source.anchor, health: 'unknown' };
      const normalized = normalizeAnnotationInput({
        sessionId: source.sessionId, kind: child.kind || source.kind,
        status: source.status === 'captured' ? 'captured' : 'reviewed', priority: child.priority || source.priority,
        title: child.title, observation: child.observation, desiredOutcome: child.desiredOutcome,
        whyItMatters: child.whyItMatters, constraints: child.constraints ?? source.constraints,
        tags: child.tags ?? source.tags, route: child.route ?? source.route, anchorHealth: 'unknown', anchor,
        environment: source.environment,
      });
      return { index, anchorPolicy, annotation: normalized, attachmentPolicy: 'source-reference' };
    });
    const preview = {
      operation: 'split', sourceAnnotationId: annotationId, sourceRevision: source.revision,
      sourceAnchorRevision: source.anchor.revision, sourcePreserved: true,
      sourceAttachments: source.attachments.map((item) => ({ id: item.id, filename: item.filename, sha256: item.sha256 })),
      children,
    };
    return { ...preview, previewDigest: `sha256:${sha256(Buffer.from(stableStringify(preview)))}` };
  }

  splitApply(annotationId, input = {}) {
    const idempotencyKey = this.#operationKey(input.idempotencyKey);
    const replay = this.#existingReceipt('split', idempotencyKey, input.previewDigest);
    if (replay) return replay;
    const preview = this.splitPreview(annotationId, input);
    if (input.previewDigest !== preview.previewDigest) throw conflict('Split confirmation no longer matches the source annotation.', 'PREVIEW_STALE');
    const operationId = randomId('split');
    const timestamp = nowIso();
    const childIds = preview.children.map(() => randomId('ann'));
    const result = { operationId, sourceAnnotationId: annotationId, childIds, previewDigest: preview.previewDigest };
    this.#transaction(() => {
      preview.children.forEach((child, index) => {
        const childId = childIds[index];
        this.#insertNormalizedAnnotation(child.annotation, childId, timestamp);
        this.db.prepare(`INSERT INTO annotation_relations(
          id, relation_type, source_annotation_id, target_annotation_id, operation_id, provenance_json, created_at
        ) VALUES (?, 'split_child', ?, ?, ?, ?, ?)`).run(
          randomId('relation'), annotationId, childId, operationId,
          jsonText({ sourceRevision: preview.sourceRevision, sourceAnchorRevision: preview.sourceAnchorRevision, anchorPolicy: child.anchorPolicy, attachmentPolicy: child.attachmentPolicy }), timestamp,
        );
      });
      this.#event('annotation', annotationId, 'annotation.split_applied', { operationId, childIds, sourcePreserved: true });
      this.#insertReceipt('split', idempotencyKey, preview.previewDigest, result, timestamp);
    });
    return result;
  }

  addNote(annotationId, input = {}) {
    const current = this.getAnnotation(annotationId);
    if (!current) throw notFound('Annotation not found.');
    const normalized = normalizeNoteInput(input);
    const id = randomId('note');
    const timestamp = nowIso();
    this.#transaction(() => {
      this.db.prepare('INSERT INTO notes(id, annotation_id, category, body, author, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        id, annotationId, normalized.category, normalized.body, normalized.author, timestamp,
      );
      this.db.prepare('UPDATE annotations SET updated_at = ?, revision = revision + 1 WHERE id = ?').run(timestamp, annotationId);
      this.#event('annotation', annotationId, 'annotation.note_added', { noteId: id, category: normalized.category, author: normalized.author });
    });
    return rowToNote(this.db.prepare('SELECT * FROM notes WHERE id = ?').get(id));
  }

  verifyAnnotation(annotationId, input = {}) {
    const current = this.getAnnotation(annotationId);
    if (!current) throw notFound('Annotation not found.');
    if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== current.revision) {
      throw conflict('Annotation changed before owner verification.', 'ANNOTATION_REVISION_CONFLICT');
    }
    if (current.status !== 'resolved') throw conflict('Owner verification requires a resolved annotation.');
    const normalized = normalizeVerificationInput(input);
    const timestamp = nowIso();
    const noteBody = normalized.note || {
      verified: 'Owner verified the annotation.',
      still_failing: 'Verification failed; the observed problem remains.',
      partial: 'Verification found a partial fix that needs follow-up.',
      not_applicable: 'The annotation is no longer applicable.',
    }[normalized.result];
    const nextStatus = normalized.result === 'verified'
      ? 'verified'
      : normalized.result === 'not_applicable'
        ? 'dismissed'
        : 'reviewed';
    const noteId = randomId('note');
    const verificationId = randomId('verification');

    this.#transaction(() => {
      this.db.prepare(`UPDATE annotations SET status = ?, resolved_at = ?, verified_at = ?, updated_at = ?, revision = revision + 1 WHERE id = ?`).run(
        nextStatus,
        normalized.result === 'verified' ? current.resolvedAt : null,
        normalized.result === 'verified' ? timestamp : null,
        timestamp,
        annotationId,
      );
      this.db.prepare('INSERT INTO notes(id, annotation_id, category, body, author, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        noteId, annotationId, 'verification', noteBody, 'owner', timestamp,
      );
      this.db.prepare(`INSERT INTO verification_history(
        id, annotation_id, result, note_id, annotation_revision, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`).run(
        verificationId, annotationId, normalized.result, noteId, current.revision + 1, timestamp,
      );
      this.#event('annotation', annotationId, 'annotation.verification_recorded', { result: normalized.result, nextStatus });
    });
    return this.getAnnotation(annotationId);
  }

  listVerificationHistory(annotationId, { limit = 200 } = {}) {
    return this.db.prepare(`SELECT * FROM verification_history WHERE annotation_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(annotationId, limit).map(rowToVerification);
  }

  reopenAnnotation(annotationId, input = {}) {
    const current = this.getAnnotation(annotationId);
    if (!current) throw notFound('Annotation not found.');
    if (input.expectedRevision !== undefined) {
      const expectedRevision = Number(input.expectedRevision);
      if (!Number.isInteger(expectedRevision) || expectedRevision < 1) throw badRequest('expectedRevision must be a positive integer.');
      if (expectedRevision !== current.revision) throw conflict(`Annotation changed since revision ${expectedRevision}; current revision is ${current.revision}.`);
    }
    if (!['resolved', 'verified', 'dismissed', 'stale'].includes(current.status)) {
      throw conflict('Only resolved, verified, dismissed, or stale annotations can be reopened.', 'ANNOTATION_NOT_REOPENABLE');
    }
    const note = normalizeNoteInput({ category: 'reopen', body: input.note || 'Annotation reopened for further review.', author: input.author || 'owner' });
    const timestamp = nowIso();
    this.#transaction(() => {
      this.db.prepare("UPDATE annotations SET status = 'reviewed', resolved_at = NULL, verified_at = NULL, updated_at = ?, revision = revision + 1 WHERE id = ?").run(timestamp, annotationId);
      this.db.prepare('INSERT INTO notes(id, annotation_id, category, body, author, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        randomId('note'), annotationId, note.category, note.body, note.author, timestamp,
      );
      this.#event('annotation', annotationId, 'annotation.reopened', { previousStatus: current.status });
    });
    return this.getAnnotation(annotationId);
  }

  async #verifiedAttachmentBytes(record) {
    const fullPath = path.resolve(this.feedbackDir, record.relativePath);
    if (!isContained(this.attachmentsDir, fullPath) || samePath(this.attachmentsDir, fullPath)) {
      throw storageError('Attachment path escapes the managed directory.');
    }
    const present = await lstatOrNull(fullPath);
    if (!present) return null;
    await assertManagedFile(fullPath, { label: 'Attachment', root: this.attachmentsDir });
    const realRoot = await fs.realpath(this.attachmentsDir);
    const realFile = await fs.realpath(fullPath);
    if (!isContained(realRoot, realFile) || samePath(realRoot, realFile)) throw storageError('Attachment resolves outside the managed directory.');
    const handle = await fs.open(fullPath, 'r');
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size !== record.byteLength) throw storageError('Stored attachment integrity check failed.');
      const body = await handle.readFile();
      const after = await handle.stat();
      if (body.length !== record.byteLength || after.size !== before.size || after.mtimeMs !== before.mtimeMs || sha256(body) !== record.sha256) {
        throw storageError('Stored attachment integrity check failed.');
      }
      return Buffer.from(body);
    } finally {
      await handle.close();
    }
  }

  async addAttachment(annotationId, input) {
    const operation = this.attachmentQueue.then(() => this.#addAttachment(annotationId, input));
    this.attachmentQueue = operation.catch(() => {});
    return operation;
  }

  async #addAttachment(annotationId, { filename, mediaType, buffer }) {
    const current = this.getAnnotation(annotationId);
    if (!current) throw notFound('Annotation not found.');
    const safeName = sanitizeFilename(filename);
    const hash = sha256(buffer);
    const extensionMap = {
      'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
      'text/plain': '.txt', 'text/markdown': '.md', 'application/json': '.json',
    };
    const extension = extensionMap[mediaType];
    if (!extension) throw storageError('Attachment media type is not supported.');
    const relativePath = path.posix.join('attachments', `${hash}${extension}`);
    const fullPath = path.join(this.feedbackDir, ...relativePath.split('/'));
    if (!isContained(this.attachmentsDir, fullPath) || samePath(this.attachmentsDir, fullPath)) throw storageError('Attachment path escapes the managed directory.');
    await assertManagedDirectory(this.attachmentsDir, { label: 'Attachment directory' });

    const duplicate = rowToAttachment(this.db.prepare('SELECT * FROM attachments WHERE annotation_id = ? AND sha256 = ? ORDER BY rowid LIMIT 1').get(annotationId, hash));
    if (duplicate) {
      if (duplicate.mediaType !== mediaType || duplicate.byteLength !== buffer.length || duplicate.relativePath !== relativePath) {
        throw conflict('Identical attachment bytes are already recorded with another representation.', 'ATTACHMENT_REPRESENTATION_CONFLICT');
      }
      const existingBytes = await this.#verifiedAttachmentBytes(duplicate);
      if (!existingBytes) {
        await fs.writeFile(fullPath, buffer, { flag: 'wx', mode: 0o600 });
        const restored = await this.#verifiedAttachmentBytes(duplicate);
        if (!restored) throw storageError('Attachment recovery did not persist verified bytes.');
      }
      return duplicate;
    }

    const otherRepresentation = rowToAttachment(this.db.prepare('SELECT * FROM attachments WHERE sha256 = ? AND media_type <> ? ORDER BY rowid LIMIT 1').get(hash, mediaType));
    if (otherRepresentation) throw conflict('Identical attachment bytes are already stored with another media type.', 'ATTACHMENT_REPRESENTATION_CONFLICT');

    let createdFile = false;
    const existingPath = await lstatOrNull(fullPath);
    if (!existingPath) {
      await fs.writeFile(fullPath, buffer, { flag: 'wx', mode: 0o600 });
      createdFile = true;
    }
    const provisional = { byteLength: buffer.length, sha256: hash, relativePath };
    const persisted = await this.#verifiedAttachmentBytes(provisional);
    if (!persisted || !persisted.equals(buffer)) {
      if (createdFile) await fs.unlink(fullPath).catch(() => {});
      throw storageError('Persisted attachment bytes do not match the request.');
    }

    const id = randomId('attachment');
    const timestamp = nowIso();
    try {
      await this.faultInjector?.('before_attachment_row');
      this.#transaction(() => {
        this.db.prepare(`INSERT INTO attachments(
          id, annotation_id, filename, media_type, byte_length, sha256, relative_path, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
          id, annotationId, safeName, mediaType, buffer.length, hash, relativePath, timestamp,
        );
        this.db.prepare('UPDATE annotations SET updated_at = ?, revision = revision + 1 WHERE id = ?').run(timestamp, annotationId);
        this.#event('annotation', annotationId, 'annotation.attachment_added', { attachmentId: id, filename: safeName, mediaType, byteLength: buffer.length, sha256: hash });
      });
      await this.faultInjector?.('after_attachment_row');
    } catch (error) {
      const survivingRow = this.db.prepare('SELECT id FROM attachments WHERE relative_path = ? LIMIT 1').get(relativePath);
      if (createdFile && !survivingRow) await fs.unlink(fullPath).catch(() => {});
      throw error;
    }
    return rowToAttachment(this.db.prepare('SELECT * FROM attachments WHERE id = ?').get(id));
  }

  async getAttachment(id) {
    const record = rowToAttachment(this.db.prepare('SELECT * FROM attachments WHERE id = ?').get(id));
    if (!record) return null;
    const body = await this.#verifiedAttachmentBytes(record);
    if (!body) return null;
    return { ...record, body };
  }

  setAttachmentControls(annotationId, attachmentId, input = {}) {
    const attachment = rowToAttachment(this.db.prepare('SELECT * FROM attachments WHERE id = ? AND annotation_id = ?').get(attachmentId, annotationId));
    if (!attachment) throw notFound('Attachment not found.');
    const existing = this.db.prepare('SELECT * FROM attachment_controls WHERE attachment_id = ?').get(attachmentId);
    if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== Number(existing?.revision || 0)) {
      throw conflict('Attachment presentation controls changed before this update.', 'ATTACHMENT_CONTROL_CONFLICT');
    }
    const reviewExcluded = input.reviewExcluded === undefined ? bool(existing?.review_excluded) : Boolean(input.reviewExcluded);
    const exportExcluded = input.exportExcluded === undefined ? bool(existing?.export_excluded) : Boolean(input.exportExcluded);
    const timestamp = nowIso();
    this.#transaction(() => {
      this.db.prepare(`INSERT INTO attachment_controls(attachment_id, review_excluded, export_excluded, updated_at, revision)
        VALUES (?, ?, ?, ?, 1)
        ON CONFLICT(attachment_id) DO UPDATE SET review_excluded = excluded.review_excluded,
          export_excluded = excluded.export_excluded, updated_at = excluded.updated_at, revision = attachment_controls.revision + 1`).run(
        attachmentId, reviewExcluded ? 1 : 0, exportExcluded ? 1 : 0, timestamp,
      );
      this.#event('annotation', annotationId, 'annotation.attachment_controls_updated', { attachmentId, reviewExcluded, exportExcluded });
    });
    const row = this.db.prepare('SELECT * FROM attachment_controls WHERE attachment_id = ?').get(attachmentId);
    return { attachmentId, reviewExcluded: bool(row.review_excluded), exportExcluded: bool(row.export_excluded), updatedAt: row.updated_at, revision: Number(row.revision) };
  }

  #destinationStateDigest() {
    const rows = this.db.prepare('SELECT id, revision FROM annotations ORDER BY id').all();
    return `sha256:${sha256(Buffer.from(stableStringify(rows)))}`;
  }

  importPreview(document = {}) {
    if (!document || typeof document !== 'object' || Array.isArray(document)) throw badRequest('Import document must be an object.', 'INVALID_IMPORT');
    const { contentDigest, ...unsigned } = document;
    const computedContentDigest = `sha256:${sha256(Buffer.from(stableStringify(unsigned)))}`;
    if (!contentDigest || contentDigest !== computedContentDigest) throw badRequest('Import content digest is invalid.', 'INVALID_IMPORT_DIGEST');
    if (!['feedback-layer.annotation@2', 'feedback-layer.session@2'].includes(document.format)) throw badRequest('Import format is not supported.', 'INVALID_IMPORT_FORMAT');
    if (document.trust?.classification !== 'untrusted-user-content' || document.trust?.execute !== false) {
      throw badRequest('Import trust metadata is invalid.', 'INVALID_IMPORT_TRUST');
    }
    const imported = document.format === 'feedback-layer.annotation@2' ? [document.annotation] : document.annotations;
    if (!Array.isArray(imported) || imported.length < 1 || imported.length > MAX_IMPORT_ANNOTATIONS) {
      throw badRequest(`Import must contain between 1 and ${MAX_IMPORT_ANNOTATIONS} annotations.`, 'INVALID_IMPORT');
    }
    const destinationStateDigest = this.#destinationStateDigest();
    const seenSourceIds = new Set();
    let totalAttachmentBytes = 0;
    const records = imported.map((source, index) => {
      if (!source || typeof source !== 'object' || Array.isArray(source)) throw badRequest(`Imported annotation ${index + 1} is invalid.`, 'INVALID_IMPORT');
      const sourceId = String(source.id || '').trim();
      if (!/^[a-zA-Z0-9_-]{1,100}$/.test(sourceId) || seenSourceIds.has(sourceId)) throw badRequest('Imported annotation identities must be unique bounded identifiers.', 'INVALID_IMPORT');
      seenSourceIds.add(sourceId);
      const normalized = normalizeAnnotationInput({
        ...source, sessionId: null, status: 'captured', anchorHealth: 'unknown',
        anchor: { ...(source.anchor || {}), health: 'unknown' },
      });
      const portableAttachments = Array.isArray(source.portableAttachments) ? source.portableAttachments : [];
      if (portableAttachments.length > MAX_IMPORT_ATTACHMENTS_PER_ANNOTATION) {
        throw badRequest(`Imported annotation exceeds ${MAX_IMPORT_ATTACHMENTS_PER_ANNOTATION} attachments.`, 'INVALID_IMPORT');
      }
      const attachments = portableAttachments.map((attachment, attachmentIndex) => {
        if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) throw badRequest('Imported attachment is invalid.', 'INVALID_IMPORT');
        const filename = sanitizeFilename(attachment.filename);
        const validated = validateAttachmentContent({
          dataBase64: attachment.dataBase64,
          mediaType: attachment.mediaType,
          expectedSha256: attachment.sha256,
        });
        totalAttachmentBytes += validated.byteLength;
        if (totalAttachmentBytes > MAX_IMPORT_TOTAL_ATTACHMENT_BYTES) {
          throw badRequest(`Imported attachment package exceeds ${MAX_IMPORT_TOTAL_ATTACHMENT_BYTES} decoded bytes.`, 'IMPORT_PACKAGE_TOO_LARGE');
        }
        return {
          index: attachmentIndex,
          filename,
          mediaType: validated.mediaType,
          byteLength: validated.byteLength,
          sha256: validated.sha256,
          dataBase64: validated.buffer.toString('base64'),
        };
      });
      const notes = (Array.isArray(source.notes) ? source.notes.slice(0, 200) : []).map((note) => normalizeNoteInput({
        category: note?.category || 'general', body: note?.body, author: note?.author || 'imported',
      }));
      const importedEvidence = importedMaterial(normalized, notes, attachments);
      const existing = this.getAnnotation(sourceId);
      const sourceDifferences = materialDifferences(existing && existingMaterial(existing), importedEvidence);
      const sourceEquivalent = Boolean(existing && sourceDifferences.length === 0);
      const remappedId = `ann_import_${sha256(Buffer.from(`${this.project.id}\0${sourceId}\0${contentDigest}`)).slice(0, 24)}`;
      const remapped = existing && !sourceEquivalent ? this.getAnnotation(remappedId) : null;
      const remapDifferences = materialDifferences(remapped && existingMaterial(remapped), importedEvidence);
      if (remapped && remapDifferences.length) {
        throw conflict('Deterministic import remap collides with materially different evidence.', 'IMPORT_REMAP_CONFLICT');
      }
      const action = !existing ? 'create' : sourceEquivalent || remapped ? 'reuse' : 'remap';
      const targetId = !existing || sourceEquivalent ? sourceId : remappedId;
      const collision = !existing
        ? { reasonCode: 'SOURCE_ID_AVAILABLE', explanation: 'The source identifier is available.', differences: [] }
        : sourceEquivalent
          ? { reasonCode: 'FULL_PORTABLE_EQUIVALENCE', explanation: 'All material portable evidence is already represented.', differences: [] }
          : remapped
            ? { reasonCode: 'DETERMINISTIC_REMAP_ALREADY_PRESENT', explanation: 'The deterministic remap already contains equivalent material evidence.', differences: [] }
            : { reasonCode: 'MATERIAL_EVIDENCE_DIFFERS', explanation: 'The source identifier is occupied by materially different evidence.', differences: sourceDifferences };
      return {
        sourceId, targetId, action, collision, normalized, notes, attachments,
      };
    });
    const preview = {
      format: 'feedback-layer.import-preview@1', sourceFormat: document.format, contentDigest,
      destinationStateDigest, records,
      counts: {
        create: records.filter((record) => record.action === 'create').length,
        reuse: records.filter((record) => record.action === 'reuse').length,
        remap: records.filter((record) => record.action === 'remap').length,
        reject: 0,
      },
      importedAuthority: { lifecycleVerification: false, externalWrites: false, promotions: false },
    };
    return { ...preview, previewDigest: `sha256:${sha256(Buffer.from(stableStringify(preview)))}` };
  }

  async importApply(document, input = {}) {
    const idempotencyKey = this.#operationKey(input.idempotencyKey);
    const replay = this.#existingReceipt('import', idempotencyKey, input.previewDigest);
    if (replay) return replay;
    const preview = this.importPreview(document);
    if (input.previewDigest !== preview.previewDigest) throw conflict('Import confirmation no longer matches the preview or destination state.', 'PREVIEW_STALE');
    const extensionMap = {
      'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
      'text/plain': '.txt', 'text/markdown': '.md', 'application/json': '.json',
    };
    const staged = [];
    const createdFinalPaths = [];
    const operationId = randomId('import');
    const timestamp = nowIso();
    try {
      await assertManagedDirectory(this.attachmentsDir, { label: 'Attachment directory' });
      for (const record of preview.records) {
        if (record.action === 'reuse') continue;
        for (const attachment of record.attachments) {
          const body = Buffer.from(attachment.dataBase64, 'base64');
          const relativePath = path.posix.join('attachments', `${attachment.sha256}${extensionMap[attachment.mediaType]}`);
          const finalPath = path.join(this.feedbackDir, ...relativePath.split('/'));
          const tempPath = path.join(this.attachmentsDir, `.import-${operationId}-${record.targetId}-${attachment.index}.tmp`);
          await fs.writeFile(tempPath, body, { flag: 'wx', mode: 0o600 });
          staged.push({ ...attachment, body, annotationId: record.targetId, relativePath, finalPath, tempPath });
        }
      }
      this.db.exec('BEGIN IMMEDIATE;');
      for (const record of preview.records) {
        if (record.action !== 'reuse') this.#insertNormalizedAnnotation(record.normalized, record.targetId, timestamp);
        if (record.action !== 'reuse') {
          for (const note of record.notes) {
            const noteId = randomId('note');
            this.db.prepare('INSERT INTO notes(id, annotation_id, category, body, author, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
              noteId, record.targetId, note.category, note.body, note.author, timestamp,
            );
          }
        }
        this.#event('annotation', record.targetId, 'annotation.imported', {
          operationId, sourceId: record.sourceId, action: record.action,
          externalAuthorityImported: false, sourceContentDigest: preview.contentDigest,
        });
      }
      for (const attachment of staged) {
        const conflictingRepresentation = this.db.prepare('SELECT id FROM attachments WHERE sha256 = ? AND media_type <> ? LIMIT 1').get(attachment.sha256, attachment.mediaType);
        if (conflictingRepresentation) throw conflict('Imported attachment conflicts with an existing representation.', 'ATTACHMENT_REPRESENTATION_CONFLICT');
        const duplicate = this.db.prepare('SELECT * FROM attachments WHERE annotation_id = ? AND sha256 = ? LIMIT 1').get(attachment.annotationId, attachment.sha256);
        if (!duplicate) {
          this.db.prepare(`INSERT INTO attachments(
            id, annotation_id, filename, media_type, byte_length, sha256, relative_path, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
            randomId('attachment'), attachment.annotationId, attachment.filename, attachment.mediaType,
            attachment.byteLength, attachment.sha256, attachment.relativePath, timestamp,
          );
        } else if (duplicate.media_type !== attachment.mediaType || Number(duplicate.byte_length) !== attachment.byteLength) {
          throw conflict('Imported attachment conflicts with an existing representation.', 'ATTACHMENT_REPRESENTATION_CONFLICT');
        }
      }
      for (const attachment of staged) {
        const existingFinal = await lstatOrNull(attachment.finalPath);
        if (existingFinal) {
          await assertManagedFile(attachment.finalPath, { label: 'Existing imported attachment', root: this.attachmentsDir });
          const existingBytes = await fs.readFile(attachment.finalPath);
          if (!existingBytes.equals(attachment.body)) throw conflict('Imported attachment bytes conflict with existing storage.', 'ATTACHMENT_REPRESENTATION_CONFLICT');
          await fs.rm(attachment.tempPath, { force: true });
        } else {
          await fs.rename(attachment.tempPath, attachment.finalPath);
          createdFinalPaths.push(attachment.finalPath);
        }
      }
      const result = { operationId, previewDigest: preview.previewDigest, records: preview.records.map(({ sourceId, targetId, action }) => ({ sourceId, targetId, action })) };
      this.#insertReceipt('import', idempotencyKey, preview.previewDigest, result, timestamp);
      this.db.exec('COMMIT;');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      for (const filePath of [...staged.map((item) => item.tempPath), ...createdFinalPaths]) await fs.rm(filePath, { force: true }).catch(() => {});
      throw error;
    }
  }

  // The unique schema-2 receipt claims the marker before a possible provider write.
  promotionEvent(annotationId, type, payload) {
    this.#event('annotation', annotationId, `promotion.${type}`, payload);
  }

  getProviderPromotion(id) {
    const receipt = this.db.prepare("SELECT 1 FROM operation_receipts WHERE operation_type = 'promotion-intent' AND json_extract(result_json, '$.promotionId') = ?").get(id);
    if (!receipt) throw notFound('Provider promotion not found.');
    return rowToPromotion(this.db.prepare('SELECT * FROM promotions WHERE id = ?').get(id));
  }

  findProviderPromotion(markerKey) {
    const receipt = this.#existingReceipt('promotion-intent', markerKey, markerKey);
    return receipt ? this.getProviderPromotion(receipt.promotionId) : null;
  }

  providerPromotionReceipt(key, digest) {
    const receipt = this.#existingReceipt('provider-promotion', this.#operationKey(key), digest);
    return receipt ? this.getProviderPromotion(receipt.promotionId) : null;
  }

  // A read-only decision can settle a replay or recovery. A fresh write claim
  // is made only at dispatch, under the same lock as its checks and audit event.
  prepareProviderPromotion(annotationId, key, digest, identity, now, { found, dispatch, assertCurrent }) {
    return this.#transaction(() => {
      assertCurrent();
      const replay = this.providerPromotionReceipt(key, digest);
      let promotion = replay || this.findProviderPromotion(identity.markerKey);
      const settled = promotion && ['promoted', 'unlinked'].includes(promotion.status);
      const recoveryOnly = promotion && (promotion.preview.mayHaveWritten || ['pending', 'uncertain'].includes(promotion.status));
      if (!settled && promotion?.preview.retryNotBefore > now) {
        throw conflict('Wait until the recorded retry time before retrying.', 'PROMOTION_RETRY_WAIT');
      }
      if (!settled && !found && !recoveryOnly) {
        if (promotion && promotion.preview.requestDigest !== digest) throw conflict('The existing attempt binds a different reviewed payload.', 'IDEMPOTENCY_CONFLICT');
        if (promotion && (promotion.preview.attempts >= 3 || !promotion.preview.failure?.retryable)) {
          throw conflict('This attempt requires owner reconciliation before another write.', 'PROMOTION_RETRY_BLOCKED');
        }
        if (!dispatch) return null;
      }
      const timestamp = nowIso();
      if (!promotion) {
        const id = randomId('promotion');
        const preview = { ...identity, state: 'pending', requestDigest: digest, attempts: 0, mayHaveWritten: false, issue: null, failure: null, retryNotBefore: 0 };
        this.db.prepare(`INSERT INTO promotions(id, annotation_id, destination, status, external_ref, preview_json, created_at, updated_at)
          VALUES (?, ?, ?, 'failed', NULL, ?, ?, ?)`).run(id, annotationId, identity.provider, jsonText(preview), timestamp, timestamp);
        this.#insertReceipt('promotion-intent', identity.markerKey, identity.markerKey, { promotionId: id }, timestamp);
        promotion = this.getProviderPromotion(id);
      }
      if (!replay) this.#insertReceipt('provider-promotion', this.#operationKey(key), digest, { promotionId: promotion.id }, timestamp);
      if (settled) return { promotion, dispatch: false };
      if (found) {
        promotion = this.#updateProviderPromotion(promotion, 'promoted', { issue: found, failure: null }, 'recovered');
        return { promotion, dispatch: false };
      }
      if (recoveryOnly) {
        promotion = this.#updateProviderPromotion(promotion, 'uncertain', { mayHaveWritten: true, failure: {
          code: 'PROMOTION_RECOVERY_PENDING', message: 'No marker found in the bounded window. Refresh can recover; another create is blocked.',
          retryable: true, retryAfterSeconds: 30, uncertain: true }, retryNotBefore: now + 30000 }, 'uncertain');
        return { promotion, dispatch: false };
      }
      promotion = this.#updateProviderPromotion(promotion, 'pending', { mayHaveWritten: true,
        attempts: promotion.preview.attempts + 1, failure: null }, 'write_attempt');
      return { promotion, dispatch: true };
    });
  }

  #updateProviderPromotion(current, status, patch, eventType) {
    // Unlink is a tombstone. A late transport result cannot restore it.
    if (current.status === 'unlinked') return current;
    const preview = { ...current.preview, ...patch, state: status };
    const externalRef = status === 'unlinked' ? null : preview.issue?.url || null;
    if (status === 'unlinked') preview.issue = null;
    this.db.prepare('UPDATE promotions SET status = ?, external_ref = ?, preview_json = ?, updated_at = ? WHERE id = ?')
      .run(status === 'promoted' ? (preview.issue?.state === 'closed' ? 'external_closed' : 'promoted') : 'failed', externalRef, jsonText(preview), nowIso(), current.id);
    this.promotionEvent(current.annotationId, eventType, { promotionId: current.id, status,
      issue: preview.issue, failure: preview.failure, attempts: preview.attempts });
    return this.getProviderPromotion(current.id);
  }

  updateProviderPromotion(id, status, patch, eventType) {
    return this.#transaction(() => this.#updateProviderPromotion(this.getProviderPromotion(id), status, patch, eventType));
  }

  createPromotion(annotationId, input = {}) {
    const current = this.getAnnotation(annotationId);
    if (!current) throw notFound('Annotation not found.');
    const normalized = normalizePromotionInput(input);
    const id = randomId('promotion');
    const timestamp = nowIso();
    const status = normalized.externalRef ? 'promoted' : 'previewed';
    this.#transaction(() => {
      this.db.prepare(`INSERT INTO promotions(
        id, annotation_id, destination, status, external_ref, preview_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id,
        annotationId,
        normalized.destination,
        status,
        normalized.externalRef,
        jsonText(normalized.preview),
        timestamp,
        timestamp,
      );
      this.#event('annotation', annotationId, 'annotation.promotion_recorded', { promotionId: id, destination: normalized.destination, status });
    });
    return rowToPromotion(this.db.prepare('SELECT * FROM promotions WHERE id = ?').get(id));
  }

  integrity() {
    const quickCheck = this.db.prepare('PRAGMA quick_check(1)').all().map((row) => Object.values(row)[0]);
    const foreignKeys = this.db.prepare('SELECT * FROM pragma_foreign_key_check LIMIT 1').all();
    let schemaVersion = null;
    let schemaOk = true;
    try {
      schemaVersion = strictSchemaVersion(this.db, PROJECT_SCHEMA_VERSION, 'Project database');
      assertSchemaShape(this.db, PROJECT_SCHEMA, 'Project database');
    } catch {
      schemaOk = false;
    }
    return {
      ok: quickCheck.length === 1 && quickCheck[0] === 'ok' && foreignKeys.length === 0 && schemaOk,
      quickCheck,
      foreignKeyViolations: foreignKeys,
      schemaVersion,
      schemaOk,
      databasePath: this.dbPath,
    };
  }

  seedDemo() {
    if (this.stats().total > 0) return false;
    const session = this.createSession({
      objective: 'Review sidebar continuity and export confirmation behavior',
      appVersion: '0.2.0-demo',
      branch: 'main',
      commitSha: '0000000000000000000000000000000000000000',
      route: '/demo',
      viewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
      environment: { browser: 'Demo browser', source: 'synthetic' },
    });

    const first = this.createAnnotation({
      sessionId: session.id,
      kind: 'improvement',
      status: 'reviewed',
      priority: 'high',
      title: 'Sidebar expansion disrupts reading position',
      observation: 'Opening a collection section pushes the document and makes me lose my reading position.',
      desiredOutcome: 'Expand the sidebar as an overlay or stable split pane without shifting the document scroll position.',
      whyItMatters: 'Long-form prompt review becomes frustrating when navigation changes the content position.',
      constraints: ['Preserve keyboard navigation.', 'Do not replace it with another dropdown.', 'Do not begin prompt synchronization in this slice.'],
      tags: ['sidebar', 'continuity', 'ux'],
      route: '/demo',
      anchorHealth: 'resolved',
      anchor: {
        anchorType: 'element',
        stableId: 'demo.sidebar.collections',
        role: 'navigation',
        accessibleName: 'Collections',
        textExcerpt: 'Collections',
        cssSelector: '[data-feedback-id="demo.sidebar.collections"]',
        tagName: 'nav',
        health: 'resolved',
        route: '/demo',
      },
    });
    this.addNote(first.id, { category: 'decision', body: 'Prefer an overlay on small screens and a user-resizable split pane on desktop.', author: 'owner' });

    const second = this.createAnnotation({
      sessionId: session.id,
      kind: 'bug',
      status: 'captured',
      priority: 'medium',
      title: 'Export confirmation is too easy to miss',
      observation: 'The export completes, but the confirmation disappears before I can confirm where the file went.',
      desiredOutcome: 'Show a persistent success banner with the destination and a dismiss action.',
      tags: ['export', 'feedback'],
      route: '/demo',
      anchorHealth: 'resolved',
      anchor: {
        anchorType: 'element',
        stableId: 'demo.toolbar.export',
        role: 'button',
        accessibleName: 'Export',
        textExcerpt: 'Export',
        cssSelector: '[data-feedback-id="demo.toolbar.export"]',
        tagName: 'button',
        health: 'resolved',
        route: '/demo',
      },
    });

    const third = this.createAnnotation({
      sessionId: session.id,
      kind: 'question',
      status: 'resolved',
      priority: 'low',
      title: 'Should collection counts include archived prompts?',
      observation: 'The count beside each collection appears to include archived prompts, but the visible list does not.',
      desiredOutcome: 'Choose one count definition and state it consistently.',
      tags: ['counts', 'product-decision'],
      route: '/demo',
      anchorHealth: 'resolved',
      anchor: {
        anchorType: 'element',
        stableId: 'demo.sidebar.collection-count',
        role: 'status',
        accessibleName: 'Collection count',
        textExcerpt: '12',
        cssSelector: '[data-feedback-id="demo.sidebar.collection-count"]',
        tagName: 'span',
        health: 'resolved',
        route: '/demo',
      },
    });
    this.addNote(third.id, { category: 'decision', body: 'Counts should reflect the currently visible filter; archived items are excluded unless Archive is selected.', author: 'owner' });

    this.createPromotion(second.id, { destination: 'markdown', preview: { title: second.title, source: 'demo' } });
    this.completeSession(session.id);
    return true;
  }
}
