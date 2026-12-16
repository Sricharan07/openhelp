import type Database from 'better-sqlite3';
import { ContextNode, DocType, KnowledgeDocument } from './types';

const embeddingToBlob = (embedding?: number[] | null): Buffer | null => {
  if (!Array.isArray(embedding) || embedding.length === 0) return null;
  return Buffer.from(new Float32Array(embedding).buffer);
};

const blobToEmbedding = (value: Buffer | null | undefined): number[] | null => {
  if (!value || value.byteLength === 0 || value.byteLength % 4 !== 0) return null;
  const copy = Buffer.from(value);
  return Array.from(new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4));
};

const parseJson = <T>(value: unknown, fallback: T): T => {
  if (typeof value !== 'string') return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
};

export class KnowledgeDatabaseManager {
  constructor(private readonly db: Database.Database) {}

  getRawDb(): Database.Database { return this.db; }

  initializeSchema(): void {
    this.db.pragma('foreign_keys = ON');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        file_path TEXT NOT NULL DEFAULT '',
        file_name TEXT NOT NULL DEFAULT '',
        raw_text TEXT NOT NULL DEFAULT '',
        structured_data TEXT NOT NULL DEFAULT '{}',
        content_hash TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_documents_type
        ON knowledge_documents(type);

      CREATE TABLE IF NOT EXISTS context_nodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        document_id INTEGER REFERENCES knowledge_documents(id) ON DELETE CASCADE,
        source_type TEXT NOT NULL,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        text_content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        embedding BLOB,
        embedding_space TEXT,
        metadata TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_context_nodes_document
        ON context_nodes(document_id);
      CREATE INDEX IF NOT EXISTS idx_context_nodes_space
        ON context_nodes(embedding_space);

      CREATE TABLE IF NOT EXISTS salary_estimates (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cache_key TEXT NOT NULL,
        estimate_json TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Old local profiles may predate these columns. SQLite has no ADD COLUMN IF
    // NOT EXISTS, so probe first and make every migration idempotent.
    const columns = new Set(
      (this.db.prepare('PRAGMA table_info(context_nodes)').all() as any[]).map((r) => String(r.name)),
    );
    if (!columns.has('embedding_space')) this.db.exec('ALTER TABLE context_nodes ADD COLUMN embedding_space TEXT');
    if (!columns.has('metadata')) this.db.exec('ALTER TABLE context_nodes ADD COLUMN metadata TEXT');
  }

  saveDocument(input: {
    type: DocType | string;
    filePath?: string;
    fileName?: string;
    rawText?: string;
    structuredData?: unknown;
    contentHash?: string | null;
    source_uri?: string;
    structured_data?: unknown;
  }): number {
    this.initializeSchema();
    const result = this.db.prepare(`
      INSERT INTO knowledge_documents
        (type, file_path, file_name, raw_text, structured_data, content_hash)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      String(input.type).toLowerCase(),
      input.filePath ?? input.source_uri ?? '',
      input.fileName ?? (input.source_uri ? require('path').basename(input.source_uri) : ''),
      input.rawText ?? '',
      JSON.stringify(input.structuredData ?? input.structured_data ?? {}),
      input.contentHash ?? null,
    );
    return Number(result.lastInsertRowid);
  }

  updateDocumentStructuredData(id: number, structuredData: unknown): void {
    this.initializeSchema();
    this.db.prepare('UPDATE knowledge_documents SET structured_data = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(JSON.stringify(structuredData ?? {}), id);
  }

  getDocumentByType(type: DocType | string): KnowledgeDocument | null {
    this.initializeSchema();
    const row = this.db.prepare(`
      SELECT * FROM knowledge_documents WHERE type = ? ORDER BY id DESC LIMIT 1
    `).get(String(type).toLowerCase()) as any;
    if (!row) return null;
    return { ...row, structured_data: parseJson(row.structured_data, {}) };
  }

  deleteDocumentsByType(type: DocType | string): void {
    this.initializeSchema();
    this.db.prepare('DELETE FROM knowledge_documents WHERE type = ?').run(String(type).toLowerCase());
  }

  saveNodes(nodes: ContextNode[], documentId?: number): number[] {
    this.initializeSchema();
    const insert = this.db.prepare(`
      INSERT INTO context_nodes
        (document_id, source_type, category, title, text_content, tags, embedding, embedding_space, metadata)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const ids: number[] = [];
    this.db.transaction(() => {
      for (const node of nodes) {
        const result = insert.run(
          documentId ?? node.document_id ?? null,
          node.source_type,
          node.category,
          node.title,
          node.text_content,
          JSON.stringify(node.tags ?? []),
          embeddingToBlob(node.embedding),
          node.embedding_space ?? null,
          node.metadata ? JSON.stringify(node.metadata) : null,
        );
        ids.push(Number(result.lastInsertRowid));
      }
    })();
    return ids;
  }

  getAllNodes(): ContextNode[] {
    this.initializeSchema();
    return (this.db.prepare('SELECT * FROM context_nodes ORDER BY id').all() as any[]).map((row) => ({
      ...row,
      tags: parseJson<string[]>(row.tags, []),
      metadata: parseJson<Record<string, unknown> | null>(row.metadata, null),
      embedding: blobToEmbedding(row.embedding),
    }));
  }

  getNodeCount(): number {
    this.initializeSchema();
    return Number((this.db.prepare('SELECT COUNT(*) AS count FROM context_nodes').get() as any)?.count ?? 0);
  }

  close(): void { this.db.close(); }

  getDossier(_company: string): null { return null; }
  isDossierStale(_company: string): boolean { return true; }
  saveDossier(_company: string, _dossier: unknown, _sources: unknown[]): void {}

  getNodesNeedingReembed(activeSpace: string): ContextNode[] {
    this.initializeSchema();
    const rows = this.db.prepare(`
      SELECT * FROM context_nodes
      WHERE embedding IS NOT NULL AND (embedding_space IS NULL OR embedding_space != ?)
      ORDER BY id
    `).all(activeSpace) as any[];
    return rows.map((row) => ({
      ...row,
      tags: parseJson<string[]>(row.tags, []),
      metadata: parseJson<Record<string, unknown> | null>(row.metadata, null),
      embedding: blobToEmbedding(row.embedding),
    }));
  }

  updateNodeEmbedding(id: number, embedding: number[], space: string): void {
    if (!Array.isArray(embedding) || embedding.length === 0 || !space) return;
    this.db.prepare('UPDATE context_nodes SET embedding = ?, embedding_space = ? WHERE id = ?')
      .run(embeddingToBlob(embedding), space, id);
  }

  saveSalaryEstimate(cacheKey: string, estimate: unknown): void {
    this.initializeSchema();
    this.db.prepare(`
      INSERT INTO salary_estimates (id, cache_key, estimate_json, updated_at)
      VALUES (1, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        cache_key = excluded.cache_key,
        estimate_json = excluded.estimate_json,
        updated_at = CURRENT_TIMESTAMP
    `).run(cacheKey, JSON.stringify(estimate));
  }

  getSalaryEstimate(): { cacheKey: string; estimate: any } | null {
    this.initializeSchema();
    const row = this.db.prepare('SELECT cache_key, estimate_json FROM salary_estimates WHERE id = 1').get() as any;
    if (!row) return null;
    try { return { cacheKey: row.cache_key, estimate: JSON.parse(row.estimate_json) }; } catch { return null; }
  }

  deleteSalaryEstimate(): void {
    this.initializeSchema();
    this.db.prepare('DELETE FROM salary_estimates').run();
  }
}
