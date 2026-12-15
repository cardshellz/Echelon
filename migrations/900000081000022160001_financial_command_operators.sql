-- The key namespace belongs to the principal. Bind each reservation to its
-- exact authenticated operator and delegation before even a pending result
-- can be read. The FK also retains the original request and receipt together.
CREATE TABLE IF NOT EXISTS public.financial_command_operators (
  command_result_id BIGINT PRIMARY KEY REFERENCES public.financial_command_results(id) ON DELETE RESTRICT,
  actor_binding_hash TEXT NOT NULL,
  intent_scope_hash TEXT NOT NULL,
  CONSTRAINT financial_command_operators_scope_chk CHECK (intent_scope_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT financial_command_operators_hash_chk CHECK (actor_binding_hash ~ '^[a-f0-9]{64}$')
);

-- Unique across targets and compatibility routes, including simultaneous
-- requests using distinct command-result lease keys.
CREATE UNIQUE INDEX IF NOT EXISTS financial_command_operators_scope_uidx
  ON public.financial_command_operators(intent_scope_hash);

CREATE OR REPLACE FUNCTION public.guard_financial_command_operator()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Command operator bindings are immutable' USING ERRCODE = '23514';
END;
$$;

DROP TRIGGER IF EXISTS guard_financial_command_operator ON public.financial_command_operators;
CREATE TRIGGER guard_financial_command_operator
  BEFORE UPDATE OR DELETE OR TRUNCATE ON public.financial_command_operators
  FOR EACH STATEMENT EXECUTE FUNCTION public.guard_financial_command_operator();
