-- A planned disconnect retains order intake until every managed listing has been
-- checked on the original seller account. Remote writes never run in this transaction.
SET LOCAL lock_timeout = '2s';

CREATE TABLE dropship.dropship_store_withdrawals (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  vendor_id integer NOT NULL REFERENCES dropship.dropship_vendors(id),
  store_connection_id integer NOT NULL,
  CONSTRAINT dropship_withdrawal_store_owner_fk FOREIGN KEY(store_connection_id,vendor_id)
    REFERENCES dropship.dropship_store_connections(id,vendor_id),
  platform text NOT NULL CHECK (platform IN ('ebay','shopify')),
  account_id text NOT NULL,
  environment text NOT NULL,
  shop_domain text,
  scope text NOT NULL CHECK (scope IN ('disconnect','selection')),
  request_key varchar(240) NOT NULL,
  actor_type text NOT NULL CHECK (actor_type IN ('vendor','admin','system','user','service')),
  actor_id text NOT NULL,
  reason varchar(500) NOT NULL,
  grace_ms bigint NOT NULL CHECK (grace_ms >= 0),
  state text NOT NULL CHECK (state IN ('pending','review','finished')),
  check_attempts integer NOT NULL DEFAULT 0 CHECK (check_attempts >= 0),
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  next_at timestamptz NOT NULL,
  last_code varchar(100),
  started_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  finished_at timestamptz,
  notified_at timestamptz,
  completion_notified_at timestamptz,
  CHECK ((state = 'finished') = (finished_at IS NOT NULL)),
  UNIQUE(vendor_id,store_connection_id,scope,request_key)
);
CREATE UNIQUE INDEX dropship_withdrawal_one_disconnect ON dropship.dropship_store_withdrawals(store_connection_id)
  WHERE scope = 'disconnect' AND state <> 'finished';
CREATE INDEX dropship_withdrawal_due ON dropship.dropship_store_withdrawals(next_at,id) WHERE state = 'pending';
CREATE INDEX dropship_withdrawal_review ON dropship.dropship_store_withdrawals(next_at,id) WHERE state = 'review' AND notified_at IS NULL;

CREATE INDEX dropship_withdrawal_completion ON dropship.dropship_store_withdrawals(next_at,id)
  WHERE state = 'finished' AND scope = 'disconnect' AND completion_notified_at IS NULL;

CREATE TABLE dropship.dropship_store_withdrawal_items (
  request_id integer NOT NULL REFERENCES dropship.dropship_store_withdrawals(id),
  listing_id integer NOT NULL REFERENCES dropship.dropship_vendor_listings(id),
  product_variant_id integer NOT NULL REFERENCES catalog.product_variants(id),
  external_listing_id text,
  external_offer_id text,
  push_job_item_id integer REFERENCES dropship.dropship_listing_push_job_items(id),
  state text NOT NULL CHECK (state IN ('pending','review','confirmed','superseded')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  sent_at timestamptz,
  verification_only boolean NOT NULL DEFAULT false,
  checked_at timestamptz,
  last_code varchar(100),
  PRIMARY KEY(request_id,listing_id),
  CHECK (state <> 'confirmed' OR (checked_at IS NOT NULL AND verification_only))
);
CREATE UNIQUE INDEX dropship_withdrawal_one_active_item ON dropship.dropship_store_withdrawal_items(listing_id)
  WHERE state IN ('pending','review');
CREATE INDEX dropship_withdrawal_listing ON dropship.dropship_store_withdrawal_items(listing_id,request_id);

-- Serialize a new push with the disconnect transaction's store lock, including
-- old workers that do not yet know about withdrawals. Never pause order capture.
CREATE FUNCTION dropship.guard_withdrawal_push() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  PERFORM 1 FROM dropship.dropship_store_connections WHERE id=NEW.store_connection_id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM dropship.dropship_store_withdrawals
             WHERE store_connection_id=NEW.store_connection_id AND state <> 'finished' AND scope='disconnect') THEN
    RAISE EXCEPTION 'DROPSHIP_STORE_WITHDRAWAL_PENDING' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER dropship_guard_withdrawal_push BEFORE INSERT OR UPDATE OF status ON dropship.dropship_listing_push_jobs
  FOR EACH ROW WHEN (NEW.status IN ('queued','processing')) EXECUTE FUNCTION dropship.guard_withdrawal_push();

-- Selection changes must not block a store's unrelated products.
CREATE FUNCTION dropship.guard_selection_withdrawal_push() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  PERFORM 1 FROM dropship.dropship_store_connections sc
    JOIN dropship.dropship_listing_push_jobs j ON j.store_connection_id=sc.id
    WHERE j.id=NEW.job_id FOR UPDATE OF sc;
  IF EXISTS (SELECT 1 FROM dropship.dropship_store_withdrawal_items i
             JOIN dropship.dropship_store_withdrawals w ON w.id=i.request_id
             WHERE i.listing_id=NEW.listing_id AND w.scope='selection' AND w.state <> 'finished'
               AND i.state IN ('pending','review')) THEN
    RAISE EXCEPTION 'DROPSHIP_SELECTION_WITHDRAWAL_PENDING' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER dropship_guard_selection_withdrawal_push BEFORE INSERT OR UPDATE OF status,listing_id
  ON dropship.dropship_listing_push_job_items FOR EACH ROW
  WHEN (NEW.status IN ('queued','processing') AND NEW.listing_id IS NOT NULL)
  EXECUTE FUNCTION dropship.guard_selection_withdrawal_push();

-- A review may be checked again, but repeating the same command must have no effect.
CREATE TABLE dropship.dropship_withdrawal_rechecks (
  request_id integer NOT NULL REFERENCES dropship.dropship_store_withdrawals(id),
  command_key varchar(240) NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY(request_id,command_key)
);
