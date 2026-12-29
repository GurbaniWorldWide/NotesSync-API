import { transaction, type Database } from './database.js';

export interface Note {
  id: string;
  title: string;
  body: string;
  deleted: boolean;
  revision: number;
}

export interface Change {
  id: string;
  title: string;
  body: string;
  deleted: boolean;
  /** The revision this edit was based on, or 0 for a note created on the device. */
  baseRevision: number;
}

export type ChangeResult =
  | { id: string; status: 'applied'; revision: number }
  | { id: string; status: 'conflict'; current: Note };

export interface ChangePage {
  notes: Note[];
  cursor: number;
  hasMore: boolean;
}

type NoteRow = Omit<Note, 'deleted'> & { deleted: number };

const toNote = (row: NoteRow): Note => ({
  id: row.id,
  title: row.title,
  body: row.body,
  deleted: row.deleted === 1,
  revision: row.revision,
});

export class SyncService {
  constructor(private readonly db: Database) {}

  /** Notes changed after `cursor`, oldest change first. Deleted notes are included. */
  changesSince(userId: number, cursor: number, limit: number): ChangePage {
    const rows = this.db
      .prepare(
        `SELECT id, title, body, deleted, revision FROM notes
         WHERE user_id = ? AND revision > ? ORDER BY revision LIMIT ?`,
      )
      .all(userId, cursor, limit + 1) as unknown as NoteRow[];
    const notes = rows.slice(0, limit).map(toNote);
    return { notes, cursor: notes.at(-1)?.revision ?? cursor, hasMore: rows.length > limit };
  }

  /** Applies changes in one transaction. A stale change is reported as a conflict and not saved. */
  apply(userId: number, changes: Change[]): ChangeResult[] {
    return transaction(this.db, () => changes.map((change) => this.applyOne(userId, change)));
  }

  private applyOne(userId: number, change: Change): ChangeResult {
    const row = this.db
      .prepare('SELECT id, title, body, deleted, revision FROM notes WHERE user_id = ? AND id = ?')
      .get(userId, change.id) as unknown as NoteRow | undefined;

    if (row && row.revision !== change.baseRevision) {
      const current = toNote(row);
      // The client may be resending a change whose response was lost. That is not a conflict.
      return hasSameContent(current, change)
        ? { id: change.id, status: 'applied', revision: current.revision }
        : { id: change.id, status: 'conflict', current };
    }

    const { revision } = this.db
      .prepare('UPDATE users SET revision = revision + 1 WHERE id = ? RETURNING revision')
      .get(userId) as { revision: number };
    this.db
      .prepare(
        `INSERT INTO notes (user_id, id, title, body, deleted, revision) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, id) DO UPDATE SET
           title = excluded.title, body = excluded.body,
           deleted = excluded.deleted, revision = excluded.revision`,
      )
      .run(userId, change.id, change.title, change.body, change.deleted ? 1 : 0, revision);
    return { id: change.id, status: 'applied', revision };
  }
}

function hasSameContent(note: Note, change: Change): boolean {
  return note.title === change.title && note.body === change.body && note.deleted === change.deleted;
}
