import type { Generated } from 'kysely';
import type { GeneratedTimestamp } from '../db/schema.js';

/** Table `context_documents`: an organization's current reference documents. */
export interface ContextDocumentsTable {
  id: Generated<string>;
  organization_id: string;
  title: string;
  /** Markdown, redacted of known secrets; at most 50 KB of UTF-8. */
  body: string;
  tags: Generated<string[]>;
  scope_kind: 'all' | 'projects';
  always_include: Generated<boolean>;
  version: Generated<number>;
  created_by: string | null;
  updated_by: string | null;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/** Table `context_document_projects`: the projects of a `projects` scope. */
export interface ContextDocumentProjectsTable {
  document_id: string;
  project_id: string;
}

/** Table `context_document_versions`: the last versions of each document. */
export interface ContextDocumentVersionsTable {
  document_id: string;
  version: number;
  change: 'created' | 'edited' | 'restored';
  restored_from: number | null;
  title: string;
  body: string;
  tags: string[];
  scope_kind: 'all' | 'projects';
  /** The scope's projects when saved; deleted ones are dropped on restore. */
  project_ids: Generated<string[]>;
  always_include: boolean;
  changed_by: string | null;
  changed_at: GeneratedTimestamp;
}

/** Table `context_document_reads`: one row per agent read, pruned after eight days. */
export interface ContextDocumentReadsTable {
  document_id: string;
  session_id: string | null;
  read_at: GeneratedTimestamp;
}
