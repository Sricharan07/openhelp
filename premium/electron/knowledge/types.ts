export enum DocType {
  RESUME = 'resume',
  JD = 'jd',
}

export interface KnowledgeDocument {
  id: number;
  type: DocType | string;
  file_path: string;
  file_name: string;
  raw_text: string;
  structured_data: any;
  content_hash?: string | null;
  created_at?: string;
  updated_at?: string;
  doc_type?: string;
  source_uri?: string;
}

export interface ContextNode {
  id?: number;
  document_id?: number | null;
  source_type: string;
  category: string;
  title: string;
  text_content: string;
  tags: string[];
  embedding?: number[] | null;
  embedding_space?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface EmbeddingWithMetadata {
  embedding: number[];
  space: string;
  provider?: string;
  dimensions?: number;
}

export interface IngestResult {
  success: boolean;
  error?: string;
  documentId?: number;
  nodeCount?: number;
}

export enum IntentType {
  INTRO = 'intro',
  PROFILE_DETAIL = 'profile_detail',
  BEHAVIORAL = 'behavioral',
  TECHNICAL = 'technical',
  CODING = 'coding',
  NEGOTIATION = 'negotiation',
  COMPANY_RESEARCH = 'company_research',
  JD_FIT = 'jd_fit',
  GENERAL = 'general',
}
