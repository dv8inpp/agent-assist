CREATE EXTENSION IF NOT EXISTS vector;
-- Vectors are 384-wide for the local multilingual-e5-small model (service/embeddings.js). hnsw, not
-- ivfflat: ivfflat with 100 lists on a few dozen rows misses good matches.

CREATE TABLE kb_articles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  category TEXT,
  source TEXT NOT NULL DEFAULT 'official',
  status TEXT NOT NULL DEFAULT 'published',
  submitted_by_user_id UUID,
  reviewed_by_user_id UUID,
  embedding VECTOR(384),
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX kb_articles_embedding_idx ON kb_articles
  USING hnsw (embedding vector_cosine_ops);

CREATE TABLE resolved_cases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_ticket_id UUID NOT NULL,
  problem_summary TEXT NOT NULL,
  symptoms TEXT,
  diagnosis TEXT,
  actions_taken TEXT,
  resolution TEXT NOT NULL,
  resolution_successful BOOLEAN,
  category TEXT,
  embedding VECTOR(384),
  indexed_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX resolved_cases_embedding_idx ON resolved_cases
  USING hnsw (embedding vector_cosine_ops);

CREATE TABLE recommendations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id UUID,
  interaction_id UUID,
  agent_user_id UUID NOT NULL,
  redacted_query TEXT NOT NULL,
  recommendation_text TEXT NOT NULL,
  confidence_level TEXT NOT NULL,
  confidence_score NUMERIC(4,3),
  evidence_kb_article_ids UUID[],
  evidence_case_ids UUID[],
  llm_model TEXT NOT NULL,
  llm_prompt_version TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE recommendation_feedback (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recommendation_id UUID NOT NULL REFERENCES recommendations(id),
  agent_user_id UUID NOT NULL,
  outcome TEXT NOT NULL,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE agent_knowledge_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  submitted_by_user_id UUID NOT NULL,
  ticket_id UUID,
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  reviewed_by_user_id UUID,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE redaction_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id UUID,
  interaction_id UUID,
  original_char_count INT,
  redacted_char_count INT,
  entities_redacted JSONB,
  created_at TIMESTAMPTZ DEFAULT now()
);
