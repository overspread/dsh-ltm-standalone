import { closeSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const APPLICATION_ID = 0x44534155;
const VERSION = 1;
const MAX_RECEIPTS = 128;
const MAX_PENDING = 32;
const STATES = ['started', 'saved', 'updated', 'coalesced', 'already_applied', 'duplicate_not_saved', 'related_not_saved', 'skipped', 'held', 'failed', 'needs_review', 'review_completed', 'admin_resolved'];
const ACTIONS = ['create', 'update', 'skip', 'hold', 'apply', 'finish'];
const ADMIN_RESOLUTIONS = ['handled_externally', 'deliberate_skip'];
const PENDING_STATUSES = ['started', 'failed', 'held', 'related_not_saved', 'needs_review'];
const BLOCKING_STATUSES = ['started', 'failed', 'related_not_saved'];
const BLOCKING_SQL = BLOCKING_STATUSES.map(status => "'" + status + "'").join(',');
const UNRESOLVED_SQL = BLOCKING_SQL + ",'needs_review'";
const MAX_REVIEW_PENDING = MAX_RECEIPTS - MAX_PENDING;
const beginImmediate = db => {
  try { db.exec('BEGIN IMMEDIATE'); }
  catch (error) { error.memoryAdmissionNotStarted = true; throw error; }
};
const key = (value, name, max = 512) => { if (typeof value !== 'string' || value.length > max || (name !== 'scope' && !value)) throw new TypeError(name + ' is invalid.'); return value; };
const cursor = value => { if (!Number.isSafeInteger(value) || value < -1) throw new TypeError('throughSeq is invalid.'); return value; };
const timestamp = now => { const value = new Date(now()); if (Number.isNaN(value.valueOf())) throw new TypeError('Invalid state timestamp.'); return value.toISOString(); };
const decode = row => row ? { id: row.id, sessionId: row.session_id, reviewId: row.review_id, throughSeq: row.through_seq, action: row.action, status: row.status, code: row.code, sourceSeqs: JSON.parse(row.source_seqs), sourceHashes: JSON.parse(row.source_hashes), createdAt: row.created_at, updatedAt: row.updated_at, resolvedBy: row.resolved_by } : null;
const sourceExcluded = ({ controls, windows, sessionId }, event) => {
  const at = typeof event.at === 'string' ? Date.parse(event.at) : NaN;
  return controls.some(control => control.exclude_before && (!Number.isFinite(at) || at <= Date.parse(control.exclude_before))) || windows.some(window => (window.cursor_session_id === sessionId && event.seq <= window.through_seq) || !Number.isFinite(at) || (at >= Date.parse(window.started_at) && (!window.ended_at || at <= Date.parse(window.ended_at))));
};

export class AutomaticMemoryPausedError extends Error {
  constructor(pausedBy) { super('Memory saving is paused by the user. Resume it through the explicit user/admin control.'); this.name = 'AutomaticMemoryPausedError'; this.code = 'AUTOMATIC_MEMORY_PAUSED'; this.pausedBy = pausedBy; }
}

/** Separate operational state. Never stores memory text, quotes, free-form reasons or tool errors. */
export class AutomaticMemoryState {
  #path; #now;
  constructor(path, { now = () => Date.now() } = {}) {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new TypeError('Automatic state path must be absolute.');
    if (typeof now !== 'function') throw new TypeError('now must be a function.');
    this.#path = path; this.#now = now;
  }
  #with(write, callback, { create = write, shortWait = false } = {}) {
    let stat;
    try { stat = lstatSync(this.#path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!stat && !create) return callback(null);
    if (!stat) {
      mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
      try { closeSync(openSync(this.#path, 'wx', 0o600)); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      stat = lstatSync(this.#path);
    }
    if (!stat.isFile() || stat.isSymbolicLink()) throw new TypeError('Automatic state must be a regular file.');
    const db = new DatabaseSync(this.#path, { readOnly: !write });
    try {
      db.exec(shortWait ? 'PRAGMA busy_timeout=200' : 'PRAGMA busy_timeout=5000');
      const version = db.prepare('PRAGMA user_version').get().user_version;
      const applicationId = db.prepare('PRAGMA application_id').get().application_id;
      if (version === 0 && applicationId === 0 && write && !db.prepare("SELECT name FROM sqlite_master WHERE type='table'").get()) {
        beginImmediate(db);
        // An independent writer may have initialized the file while we waited.
        const currentVersion = db.prepare('PRAGMA user_version').get().user_version;
        const currentId = db.prepare('PRAGMA application_id').get().application_id;
        if (currentVersion === VERSION && currentId === APPLICATION_ID) {
          db.exec('ROLLBACK'); return callback(db);
        }
        if (currentVersion !== 0 || currentId !== 0 || db.prepare("SELECT name FROM sqlite_master WHERE type='table'").get()) throw new TypeError('Unsupported automatic state database; left unchanged.');
        db.exec(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=${VERSION};
          CREATE TABLE controls (level TEXT NOT NULL, identity TEXT NOT NULL, paused INTEGER NOT NULL CHECK(paused IN (0,1)), updated_at TEXT NOT NULL, exclude_before TEXT, PRIMARY KEY(level,identity));
          CREATE TABLE pause_windows (id TEXT PRIMARY KEY,level TEXT NOT NULL,identity TEXT NOT NULL,started_at TEXT NOT NULL,ended_at TEXT,cursor_session_id TEXT,through_seq INTEGER NOT NULL);
          CREATE TABLE receipts (id TEXT PRIMARY KEY, scope TEXT NOT NULL, session_id TEXT NOT NULL, review_id TEXT NOT NULL, through_seq INTEGER NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL, code TEXT, operation_key TEXT, source_seqs TEXT NOT NULL, source_hashes TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, resolved_by TEXT);
          CREATE INDEX receipts_scope ON receipts(scope,session_id,updated_at); COMMIT;`);
      } else if (version !== VERSION || applicationId !== APPLICATION_ID) throw new TypeError('Unsupported automatic state database; left unchanged.');
      return callback(db);
    } finally { db.close(); }
  }
  #identity({ scope = '', sessionId = '' } = {}) { return { scope: key(scope, 'scope', 240), sessionId: typeof sessionId === 'string' && sessionId.length <= 512 ? sessionId : key(sessionId, 'sessionId') }; }
  status(identity) {
    const { scope, sessionId } = this.#identity(identity);
    return this.#with(false, db => {
      const pausedBy = this.#pausedBy(db, scope, sessionId);
      const rows = db ? db.prepare("SELECT * FROM receipts WHERE scope=? AND (?='' OR session_id=?) ORDER BY updated_at DESC,rowid DESC LIMIT 1").all(scope, sessionId, sessionId) : [];
      const counts = (sid = '') => db ? db.prepare("SELECT coalesce(sum(status='held'),0) AS held, coalesce(sum(status IN (" + BLOCKING_SQL + ")),0) AS blocked, coalesce(sum(status='needs_review'),0) AS needsReview FROM receipts WHERE scope=? AND (?='' OR session_id=?) AND resolved_by IS NULL").get(scope, sid, sid) : { held: 0, blocked: 0, needsReview: 0 };
      const project = counts(), local = sessionId ? counts(sessionId) : project;
      const lastSavedAt = db?.prepare("SELECT max(updated_at) AS at FROM receipts WHERE scope=? AND (?='' OR session_id=?) AND status IN ('saved','updated','coalesced')").get(scope, sessionId, sessionId)?.at ?? null;
      return { schemaVersion: VERSION, paused: pausedBy.length > 0, pausedBy, pendingCount: local.held, unresolvedCount: local.blocked + local.needsReview, needsReviewCount: local.needsReview, projectPendingCount: project.held, projectUnresolvedCount: project.blocked + project.needsReview, projectBlockedCount: project.blocked, projectNeedsReviewCount: project.needsReview, projectQueueLimit: MAX_PENDING, projectQueueFull: project.blocked >= MAX_PENDING, lastReceipt: decode(rows[0]), lastSavedAt };
    });
  }
  setPaused({ scope = '', sessionId = '', level, paused, throughSeq = -1 }) {
    this.#identity({ scope, sessionId });
    if (!['session', 'project'].includes(level) || typeof paused !== 'boolean') throw new TypeError('A session/project level and boolean paused are required.');
    cursor(throughSeq); const identity = level === 'session' ? key(sessionId, 'sessionId') : scope;
    this.#with(true, db => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const at = timestamp(this.#now); const old = db.prepare('SELECT paused FROM controls WHERE level=? AND identity=?').get(level, identity);
        db.prepare('INSERT INTO controls(level,identity,paused,updated_at) VALUES(?,?,?,?) ON CONFLICT(level,identity) DO UPDATE SET paused=excluded.paused,updated_at=excluded.updated_at').run(level, identity, paused ? 1 : 0, at);
        if (paused && old?.paused !== 1) db.prepare('INSERT INTO pause_windows VALUES(?,?,?,?,NULL,?,?)').run(randomUUID(), level, identity, at, sessionId || null, throughSeq);
        if (!paused) db.prepare('UPDATE pause_windows SET ended_at=? WHERE level=? AND identity=? AND ended_at IS NULL').run(at, level, identity);
        const discarded = db.prepare('SELECT started_at FROM pause_windows WHERE level=? AND identity=? ORDER BY started_at DESC,rowid DESC LIMIT -1 OFFSET 64').all(level, identity);
        if (discarded.length) {
          const boundary = discarded[0].started_at;
          db.prepare('UPDATE controls SET exclude_before=CASE WHEN exclude_before IS NULL OR exclude_before<? THEN ? ELSE exclude_before END WHERE level=? AND identity=?').run(boundary, boundary, level, identity);
          db.prepare('DELETE FROM pause_windows WHERE id IN (SELECT id FROM pause_windows WHERE level=? AND identity=? ORDER BY started_at DESC,rowid DESC LIMIT -1 OFFSET 64)').run(level, identity);
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    });
    return this.status({ scope, sessionId });
  }
  #pausedBy(db, scope, sessionId) {
    if (!db) return [];
    return db.prepare("SELECT level FROM controls WHERE paused=1 AND ((level='project' AND identity=?) OR (level='session' AND identity=?)) ORDER BY level").all(scope, sessionId).map(row => row.level);
  }
  pausedBy(identity) {
    const { scope, sessionId } = this.#identity(identity);
    return this.#with(false, db => this.#pausedBy(db, scope, sessionId));
  }
  assertWritable(identity) {
    const { scope, sessionId } = this.#identity(identity);
    this.#with(false, db => this.#assertUnpaused(db, scope, sessionId));
  }
  #withSourcePolicy(identity, callback) {
    const { scope, sessionId } = this.#identity(identity);
    return this.#with(false, db => {
      if (!db) return callback(null);
      db.exec('BEGIN');
      try {
        const controls = db.prepare("SELECT * FROM controls WHERE (level='project' AND identity=?) OR (level='session' AND identity=?)").all(scope, sessionId);
        const windows = db.prepare("SELECT * FROM pause_windows WHERE (level='project' AND identity=?) OR (level='session' AND identity=?)").all(scope, sessionId);
        const result = callback({ controls, windows, sessionId });
        db.exec('COMMIT'); return result;
      } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
    });
  }
  assertSourcesAllowed(identity, events) {
    return this.#withSourcePolicy(identity, policy => {
      if (!policy) return;
      for (const event of events) {
        if (sourceExcluded(policy, event)) {
          const error = new Error('Sources from a paused saving window must not be saved after resume.'); error.code = 'PAUSED_SOURCE_EXCLUDED'; throw error;
        }
      }
    });
  }
  filterSources(identity, events) {
    if (!Array.isArray(events)) throw new TypeError('Sources must be an array.');
    if (!events.length) return [];
    return this.#withSourcePolicy(identity, policy => events.filter(event => !policy || !sourceExcluded(policy, event)));
  }
  list({ scope = '', sessionId = '', kind = 'receipts', limit = 20 } = {}) {
    this.#identity({ scope, sessionId });
    if (!['receipts', 'holds', 'unresolved'].includes(kind) || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RECEIPTS) throw new TypeError('Invalid receipt list options.');
    const filter = kind === 'holds' ? " AND resolved_by IS NULL AND status='held'" : kind === 'unresolved' ? ' AND resolved_by IS NULL AND status IN (' + UNRESOLVED_SQL + ')' : '';
    return this.#with(false, db => db ? db.prepare("SELECT * FROM receipts WHERE scope=? AND (?='' OR session_id=?)" + filter + ' ORDER BY updated_at DESC,rowid DESC LIMIT ?').all(scope, sessionId, sessionId, limit).map(decode) : []);
  }
  begin({ scope = '', sessionId, reviewId, throughSeq, action, operationKey = null, sourceSeqs = [], sourceHashes = [], resolves = [] }, { shortWait = false, details = false } = {}) {
    this.#identity({ scope, sessionId }); key(sessionId, 'sessionId'); key(reviewId, 'reviewId'); cursor(throughSeq);
    if (!ACTIONS.includes(action) || (operationKey !== null && !/^[a-f0-9]{64}$/u.test(operationKey)) || !Array.isArray(sourceSeqs) || sourceSeqs.length > 32 || sourceSeqs.some(seq => !Number.isSafeInteger(seq) || seq < 0 || seq > throughSeq) || !Array.isArray(sourceHashes) || sourceHashes.length > 32 || sourceHashes.some(hash => !/^[a-f0-9]{64}$/u.test(hash)) || !Array.isArray(resolves) || resolves.length > MAX_PENDING || resolves.some(value => typeof value !== 'string' || !value || value.length > 512)) throw new TypeError('Invalid receipt metadata.');
    return this.#with(true, db => {
      beginImmediate(db);
      try {
        this.#assertUnpaused(db, scope, sessionId);
        if (action === 'finish') {
          const pending = db.prepare('SELECT id FROM receipts WHERE scope=? AND session_id=? AND through_seq<=? AND resolved_by IS NULL AND status IN (' + UNRESOLVED_SQL + ') LIMIT ?').all(scope, sessionId, throughSeq, MAX_RECEIPTS);
          if (pending.length) throw Object.assign(new Error('Review still has unresolved operations.'), { code: 'AUTOMATIC_MEMORY_REVIEW_INCOMPLETE', receiptIds: pending.map(row => row.id) });
        }
        const resolving = this.#validateResolutions(db, resolves, scope, sessionId, throughSeq);
        const retrying = operationKey && db.prepare("SELECT id,status,code FROM receipts WHERE scope=? AND session_id=? AND operation_key=? AND resolved_by IS NULL AND status IN ('started','failed','held','related_not_saved')").get(scope, sessionId, operationKey);
        const retryingBlocking = retrying && BLOCKING_STATUSES.includes(retrying.status);
        if (action !== 'finish' && !resolving && !retryingBlocking && db.prepare("SELECT count(*) AS n FROM receipts WHERE scope=? AND resolved_by IS NULL AND status IN (" + BLOCKING_SQL + ")").get(scope).n >= MAX_PENDING) {
          const error = new Error('Automatic memory pending queue is full (' + MAX_PENDING + ' unresolved operations or more in this project). This action was not accepted. Inspect memory_session_status before retrying. Do not finish this review. Scope: ' + scope);
          error.code = 'AUTOMATIC_MEMORY_QUEUE_FULL';
          throw error;
        }
        if (retrying) {
          db.prepare("UPDATE receipts SET status='started',code=CASE WHEN code='markdown_write_failed' THEN code ELSE NULL END,review_id=?,through_seq=?,source_seqs=?,source_hashes=?,updated_at=? WHERE id=?").run(reviewId, throughSeq, JSON.stringify(sourceSeqs), JSON.stringify(sourceHashes), timestamp(this.#now), retrying.id);
          db.exec('COMMIT'); return details ? { id: retrying.id, previousStatus: retrying.status, previousCode: retrying.code } : retrying.id;
        }
        const id = randomUUID(); const at = timestamp(this.#now);
        db.prepare("INSERT INTO receipts VALUES(?,?,?,?,?,?,?,NULL,?,?,?,?,?,NULL)").run(id, scope, sessionId, reviewId, throughSeq, action, action === 'finish' ? 'review_completed' : 'started', operationKey, JSON.stringify(sourceSeqs), JSON.stringify(sourceHashes), at, at);
        if (action === 'finish') this.#prune(db, scope);
        db.exec('COMMIT'); return details ? { id, previousStatus: null, previousCode: null } : id;
      } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
    }, { shortWait });
  }
  #assertUnpaused(db, scope, sessionId) {
    const pausedBy = this.#pausedBy(db, scope, sessionId);
    if (pausedBy.length) throw new AutomaticMemoryPausedError(pausedBy);
  }
  #validateResolutions(db, resolves, scope, sessionId, throughSeq) {
    if (!resolves.length) return false;
    const lookup = db.prepare('SELECT scope,session_id,through_seq,status,resolved_by FROM receipts WHERE id=?');
    let blocking = false;
    for (const id of resolves) {
      const row = lookup.get(id);
      if (!row || row.scope !== scope || row.session_id !== sessionId || row.through_seq > throughSeq) {
        throw new TypeError('Resolved receipt must belong to this session and scope within the reviewed boundary.');
      }
      if (row.resolved_by === null && BLOCKING_STATUSES.includes(row.status)) blocking = true;
    }
    return blocking;
  }
  recordRejected({ scope, sessionId, reviewId, throughSeq, action, operationKey, sourceSeqs, id, code }) {
    this.#identity({ scope, sessionId }); key(sessionId, 'sessionId'); key(reviewId, 'reviewId'); key(id, 'receiptId'); cursor(throughSeq);
    if (!ACTIONS.includes(action) || action === 'finish' || !/^[a-f0-9]{64}$/u.test(operationKey) || !/^[a-z0-9_]{1,80}$/u.test(code) || !Array.isArray(sourceSeqs) || sourceSeqs.length > 32 || sourceSeqs.some(seq => !Number.isSafeInteger(seq) || seq < 0 || seq > throughSeq)) throw new TypeError('Invalid rejected operation metadata.');
    return this.#with(true, db => {
      beginImmediate(db);
      try {
        const old = db.prepare("SELECT id FROM receipts WHERE scope=? AND session_id=? AND operation_key=? AND through_seq<=? AND status IN (" + UNRESOLVED_SQL + ") AND resolved_by IS NULL ORDER BY through_seq DESC,rowid DESC LIMIT 1").get(scope, sessionId, operationKey, throughSeq);
        if (old) { db.exec('COMMIT'); return old.id; }
        this.#assertUnpaused(db, scope, sessionId);
        const count = db.prepare("SELECT count(*) AS n FROM receipts WHERE scope=? AND status='needs_review' AND resolved_by IS NULL").get(scope).n;
        if (count >= MAX_REVIEW_PENDING) { db.exec('ROLLBACK'); return null; }
        const at = timestamp(this.#now);
        db.prepare("INSERT INTO receipts VALUES(?,?,?,?,?,?,'needs_review',?,?,?,'[]',?,?,NULL)").run(id, scope, sessionId, reviewId, throughSeq, action, code, operationKey, JSON.stringify(sourceSeqs), at, at);
        this.#prune(db, scope);
        db.exec('COMMIT'); return id;
      } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
    }, { shortWait: true });
  }
  complete(id, { status, code = null, resolves = [] } = {}, { shortWait = false } = {}) {
    key(id, 'receiptId');
    if (!STATES.includes(status) || (code !== null && (typeof code !== 'string' || !/^[a-z0-9_]{1,80}$/u.test(code))) || !Array.isArray(resolves) || resolves.length > MAX_PENDING || resolves.some(value => typeof value !== 'string' || !value || value.length > 512)) throw new TypeError('Invalid receipt outcome.');
    return this.#with(true, db => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db.prepare('SELECT * FROM receipts WHERE id=?').get(id); if (!row) throw new TypeError('Receipt not found.');
        this.#validateResolutions(db, resolves, row.scope, row.session_id, row.through_seq);
        // Keep the admitted receipt if the separate re-review backlog is full.
        if (status === 'needs_review' && row.status !== 'needs_review') {
          const count = db.prepare("SELECT count(*) AS n FROM receipts WHERE scope=? AND status='needs_review' AND resolved_by IS NULL").get(row.scope).n;
          if (count >= MAX_REVIEW_PENDING) status = 'failed';
        }
        const at = timestamp(this.#now);
        db.prepare('UPDATE receipts SET status=?,code=?,updated_at=? WHERE id=?').run(status, code, at, id);
        if (!['started', 'failed', 'related_not_saved', 'needs_review'].includes(status)) {
          for (const target of resolves) if (target !== id) db.prepare('UPDATE receipts SET resolved_by=?,updated_at=? WHERE id=? AND resolved_by IS NULL AND status IN (' + PENDING_STATUSES.map(() => '?').join(',') + ')').run(id, at, target, ...PENDING_STATUSES);
          if (row.operation_key) db.prepare("UPDATE receipts SET resolved_by=?,updated_at=? WHERE scope=? AND session_id=? AND operation_key=? AND id<>? AND resolved_by IS NULL AND through_seq<=? AND status='needs_review'").run(id, at, row.scope, row.session_id, row.operation_key, id, row.through_seq);
        }
        this.#prune(db, row.scope);
        db.exec('COMMIT'); return decode(db.prepare('SELECT * FROM receipts WHERE id=?').get(id));
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }, { shortWait });
  }
  /** Explicit CLI/admin-only decision; never registered as a model tool. */
  resolveReceipts({ scope, receiptIds, resolution } = {}) {
    key(scope, 'scope', 240);
    if (!Array.isArray(receiptIds) || !receiptIds.length || receiptIds.length > MAX_PENDING || new Set(receiptIds).size !== receiptIds.length || receiptIds.some(id => typeof id !== 'string' || !id || id.length > 512) || !ADMIN_RESOLUTIONS.includes(resolution)) throw new TypeError('Provide 1 to 32 unique receipt IDs and handled_externally or deliberate_skip resolution.');
    return this.#with(true, db => {
      if (!db) throw new TypeError('No automatic state exists; no receipts were resolved.');
      db.exec('BEGIN IMMEDIATE');
      try {
        const targets = receiptIds.map(id => {
          const row = db.prepare('SELECT * FROM receipts WHERE id=?').get(id);
          if (!row || row.scope !== scope || row.resolved_by || !PENDING_STATUSES.includes(row.status)) throw new TypeError('Every receipt must be unresolved, pending and in the explicitly selected scope.');
          return row;
        });
        const id = randomUUID(), at = timestamp(this.#now);
        db.prepare("INSERT INTO receipts VALUES(?,?,?, ?,?,'admin_resolve','admin_resolved',?,NULL,'[]','[]',?,?,NULL)").run(id, scope, '', 'admin:' + id, Math.max(...targets.map(row => row.through_seq)), resolution, at, at);
        for (const target of targets) db.prepare('UPDATE receipts SET resolved_by=?,updated_at=? WHERE id=?').run(id, at, target.id);
        this.#prune(db, scope);
        const receipt = decode(db.prepare('SELECT * FROM receipts WHERE id=?').get(id));
        db.exec('COMMIT');
        return { status: 'admin_resolved', scope, resolvedReceiptIds: [...receiptIds], receipt };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }, { create: false });
  }
  #prune(db, scope) {
    db.prepare("DELETE FROM receipts WHERE scope=? AND id IN (SELECT id FROM receipts WHERE scope=? AND (resolved_by IS NOT NULL OR status NOT IN (" + UNRESOLVED_SQL + ")) ORDER BY updated_at DESC,rowid DESC LIMIT -1 OFFSET ?)").run(scope, scope, MAX_RECEIPTS - MAX_PENDING);
  }
  close() {}
}

/** Guard for automatic, approval-based and explicit management write entrances. */
export const createMemoryWriteGuard = (state, scopeForExec = () => '') => (exec, { scope, sources } = {}) => {
  const currentScope = scopeForExec(exec); const sessionId = exec?.agent?.session?.id ?? exec?.sessionId ?? '';
  state.assertWritable({ scope: currentScope, sessionId });
  if (scope !== undefined && scope !== currentScope) state.assertWritable({ scope, sessionId });
  if (sources) state.assertSourcesAllowed({ scope: scope ?? currentScope, sessionId }, sources);
};
