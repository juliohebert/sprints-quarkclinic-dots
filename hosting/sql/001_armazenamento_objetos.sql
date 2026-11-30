-- Migration 001: armazenamento de objetos (contrato get/put do Worker).
-- Somente criação; nenhuma operação destrutiva. A tabela de controle `migracoes_schema` é criada pelo executor.
-- Reversão (só com autorização do PO e conferência de dados): remover a tabela manualmente; não há script automático.

CREATE TABLE armazenamento_objetos (
  ambiente       text        NOT NULL,
  chave          text        NOT NULL,
  conteudo       text        NOT NULL,               -- texto exato gravado (nunca reformatado)
  etag           text        NOT NULL,               -- sha256 do conteúdo, 32 primeiros caracteres hexadecimais
  versao         bigint      NOT NULL DEFAULT 1,     -- contador de gravações (auditoria; não é o etag)
  atualizado_em  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT armazenamento_objetos_pk PRIMARY KEY (ambiente, chave),
  CONSTRAINT armazenamento_objetos_ambiente_ck CHECK (ambiente IN ('real', 'demo')),
  CONSTRAINT armazenamento_objetos_chave_ck CHECK (chave ~ '^[!-~]{1,200}$'),
  CONSTRAINT armazenamento_objetos_etag_ck CHECK (etag ~ '^[0-9a-f]{32}$'),
  CONSTRAINT armazenamento_objetos_versao_ck CHECK (versao >= 1)
);

-- Retenção dos cortes Jira (consulta por idade); parcial para não indexar o restante.
CREATE INDEX armazenamento_objetos_cortes_idx
  ON armazenamento_objetos (ambiente, atualizado_em)
  WHERE chave LIKE 'jira-sync/cut-%';
