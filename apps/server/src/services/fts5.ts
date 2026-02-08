"use strict";

import sql from "./sql.js";
import log from "./log.js";
import becca from "../becca/becca.js";
import eventService from "./events.js";
import config from "./config.js";
import { normalize } from "./utils.js";
import { preprocessNoteContent } from "./search/expressions/note_content_fulltext.js";

const SEARCHABLE_TYPES = new Set(["text", "code", "mermaid", "canvas", "mindMap"]);
const SEARCHABLE_TYPES_SQL = Array.from(SEARCHABLE_TYPES).map((t) => `'${t}'`).join(", ");

// Maximum content size for indexing (2MB, same as search)
const MAX_INDEX_CONTENT_SIZE = 2 * 1024 * 1024;

// Batch size for rebuildIndex to avoid loading all content into memory at once
const REBUILD_BATCH_SIZE = 500;

let initialized = false;

/**
 * Check whether the SQLite build includes FTS5 support.
 * Probes by creating a temporary FTS5 table.
 */
function isFts5Available(): boolean {
    try {
        sql.execute(`CREATE VIRTUAL TABLE IF NOT EXISTS _fts5_probe USING fts5(x)`);
        sql.execute(`DROP TABLE IF EXISTS _fts5_probe`);
        return true;
    } catch {
        return false;
    }
}

/**
 * Create the FTS5 virtual table if it doesn't exist.
 */
function createTable(): void {
    sql.execute(`CREATE VIRTUAL TABLE IF NOT EXISTS note_content_fts USING fts5(
        noteId UNINDEXED,
        content,
        tokenize='unicode61 remove_diacritics 2'
    )`);
}

/**
 * Returns true if FTS5 is available and the index has been initialized.
 */
function isReady(): boolean {
    return initialized;
}

/**
 * Escape a string for use in an FTS5 MATCH expression.
 * Removes FTS5 special characters and wraps the result so that
 * reserved keywords (AND, OR, NOT, NEAR) are treated as literals.
 */
function escapeFts5Token(token: string): string {
    // Remove FTS5 special characters that could cause parse errors
    return token.replace(/["*^:()]/g, " ").trim();
}

/**
 * Search the FTS5 index and return matching noteIds.
 * Each token is normalized, escaped, and joined with AND for prefix matching.
 */
function searchNoteIds(tokens: string[]): Set<string> {
    if (!isReady()) {
        return new Set();
    }

    try {
        const matchTerms = tokens
            .map((t) => normalize(t))
            .map((t) => escapeFts5Token(t))
            .filter((t) => t.length > 0)
            // Wrapping each term in double quotes makes FTS5 treat it as a literal phrase,
            // which neutralizes reserved keywords like AND, OR, NOT, NEAR.
            .map((t) => `"${t}"*`);

        if (matchTerms.length === 0) {
            return new Set();
        }

        const matchExpr = matchTerms.join(" AND ");

        const rows = sql.getRows<{ noteId: string }>(
            `SELECT noteId FROM note_content_fts WHERE note_content_fts MATCH ?`,
            [matchExpr]
        );

        return new Set(rows.map((r) => r.noteId));
    } catch (e: any) {
        log.error(`FTS5 search error: ${e.message}`);
        return new Set();
    }
}

/**
 * Index (or re-index) a single note in the FTS5 table.
 * Skips protected, deleted, or non-searchable note types.
 */
function indexNote(noteId: string): void {
    if (!isReady()) {
        return;
    }

    const note = becca.notes[noteId];
    if (!note || note.isProtected || !SEARCHABLE_TYPES.has(note.type)) {
        // If the note is no longer indexable, make sure it's removed
        removeNote(noteId);
        return;
    }

    try {
        const row = sql.getRowOrNull<{ content: string | null }>(
            `SELECT content FROM notes JOIN blobs USING (blobId)
             WHERE noteId = ? AND isDeleted = 0 AND isProtected = 0`,
            [noteId]
        );

        if (!row || !row.content) {
            removeNote(noteId);
            return;
        }

        const content = row.content;
        if (typeof content !== "string" || content.length > MAX_INDEX_CONTENT_SIZE) {
            removeNote(noteId);
            return;
        }

        const processed = preprocessNoteContent(content, note.type, note.mime);
        if (!processed) {
            removeNote(noteId);
            return;
        }

        sql.transactional(() => {
            sql.execute(`DELETE FROM note_content_fts WHERE noteId = ?`, [noteId]);
            sql.execute(`INSERT INTO note_content_fts (noteId, content) VALUES (?, ?)`, [noteId, processed]);
        });
    } catch (e: any) {
        log.error(`FTS5 indexNote error for ${noteId}: ${e.message}`);
    }
}

/**
 * Remove a note from the FTS5 index.
 */
function removeNote(noteId: string): void {
    if (!isReady()) {
        return;
    }

    try {
        sql.execute(`DELETE FROM note_content_fts WHERE noteId = ?`, [noteId]);
    } catch (e: any) {
        log.error(`FTS5 removeNote error for ${noteId}: ${e.message}`);
    }
}

/**
 * Rebuild the entire FTS5 index from scratch.
 * Processes notes in batches to avoid loading all content into memory at once.
 */
function rebuildIndex(): void {
    const start = Date.now();

    try {
        sql.execute(`DELETE FROM note_content_fts`);

        // First, get the list of noteIds to index (lightweight query — no content).
        const noteIds = sql.getColumn<string>(`
            SELECT noteId
            FROM notes JOIN blobs USING (blobId)
            WHERE type IN (${SEARCHABLE_TYPES_SQL})
              AND isDeleted = 0
              AND isProtected = 0
              AND LENGTH(content) < ${MAX_INDEX_CONTENT_SIZE}
        `);

        let count = 0;

        // Process in batches to avoid loading all content into memory at once.
        for (let offset = 0; offset < noteIds.length; offset += REBUILD_BATCH_SIZE) {
            const batchIds = noteIds.slice(offset, offset + REBUILD_BATCH_SIZE);
            const placeholders = batchIds.map(() => "?").join(", ");

            const rows = sql.getRows<{
                noteId: string;
                type: string;
                mime: string;
                content: string;
            }>(`
                SELECT noteId, type, mime, content
                FROM notes JOIN blobs USING (blobId)
                WHERE noteId IN (${placeholders})
            `, batchIds);

            for (const row of rows) {
                if (!row.content || typeof row.content !== "string") {
                    continue;
                }

                try {
                    const processed = preprocessNoteContent(row.content, row.type, row.mime);
                    if (processed) {
                        sql.execute(
                            `INSERT INTO note_content_fts (noteId, content) VALUES (?, ?)`,
                            [row.noteId, processed]
                        );
                        count++;
                    }
                } catch (e: any) {
                    log.error(`FTS5 index error for note ${row.noteId}: ${e.message}`);
                }
            }
        }

        const elapsed = Date.now() - start;
        log.info(`FTS5 index rebuilt: ${count} notes indexed in ${elapsed}ms`);
    } catch (e: any) {
        log.error(`FTS5 rebuildIndex error: ${e.message}`);
    }
}

/**
 * Initialize the FTS5 index. Called once after becca loads.
 */
function initialize(): void {
    if (config.General.readOnly) {
        log.info("FTS5: skipping initialization in read-only mode");
        return;
    }

    if (!isFts5Available()) {
        log.info("FTS5: not available in this SQLite build, full-text search will use brute-force fallback");
        return;
    }

    try {
        createTable();

        // Check if the table is empty (needs initial population)
        const rowCount = sql.getValue<number>(`SELECT COUNT(*) FROM note_content_fts`);
        if (rowCount === 0) {
            rebuildIndex();
        }

        initialized = true;
        log.info("FTS5: initialized successfully");
    } catch (e: any) {
        log.error(`FTS5 initialization error: ${e.message}`);
    }
}

// --- Event subscriptions for incremental index updates ---
// NOTE_CONTENT_CHANGE is not subscribed because ENTITY_CHANGED already fires
// for all note saves (including content changes via _setContent → save()),
// and subscribing to both would cause double indexing.

eventService.subscribe(eventService.ENTITY_CHANGED, ({ entityName, entity }: { entityName: string; entity: any }) => {
    if (!isReady()) return;

    if (entityName === "notes") {
        indexNote(entity.noteId);
    }
});

eventService.subscribe(eventService.ENTITY_DELETED, ({ entityName, entity }: { entityName: string; entity: any }) => {
    if (!isReady()) return;

    if (entityName === "notes") {
        removeNote(entity.noteId);
    }
});

eventService.subscribe(eventService.ENTITY_CHANGE_SYNCED, ({ entityName, entityRow }: { entityName: string; entityRow: any }) => {
    if (!isReady()) return;

    if (entityName === "notes") {
        indexNote(entityRow.noteId);
    } else if (entityName === "blobs") {
        // A blob changed — find which notes reference it and re-index them
        const noteIds = sql.getColumn<string>(
            `SELECT noteId FROM notes WHERE blobId = ? AND isDeleted = 0`,
            [entityRow.blobId]
        );
        for (const noteId of noteIds) {
            indexNote(noteId);
        }
    }
});

eventService.subscribe(eventService.ENTITY_DELETE_SYNCED, ({ entityName, entityId }: { entityName: string; entityId: string }) => {
    if (!isReady()) return;

    if (entityName === "notes") {
        removeNote(entityId);
    }
});

// Note: initialization is triggered from app.ts after becca loads, not here,
// to avoid circular dependency issues at module load time.

export default {
    isFts5Available,
    isReady,
    searchNoteIds,
    indexNote,
    removeNote,
    rebuildIndex,
    initialize,
    SEARCHABLE_TYPES
};
