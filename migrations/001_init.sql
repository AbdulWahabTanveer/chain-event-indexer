-- One row per chain: how far we got, and what the node said when we got there.
CREATE TABLE sync_state (
  chain_id         bigint PRIMARY KEY,
  contracts        text NOT NULL,          -- what this database was built from; see Store.init
  start_block      bigint NOT NULL,
  indexed_number   bigint NOT NULL,        -- last block fully applied, start_block - 1 when none
  indexed_hash     text,
  finalized_number bigint NOT NULL,        -- never rolled back past this
  head_number      bigint NOT NULL,
  head_time        timestamptz,
  observed_at      timestamptz,            -- last time the writer heard from a node
  feed_floor       bigint NOT NULL DEFAULT 0,  -- highest feed.seq already pruned
  CHECK (finalized_number <= indexed_number)
);

-- Every block from finalized_number up, plus every older block that has events.
CREATE TABLE blocks (
  chain_id    bigint NOT NULL,
  hash        text NOT NULL,
  number      bigint NOT NULL,
  parent_hash text NOT NULL,
  time        timestamptz NOT NULL,
  PRIMARY KEY (chain_id, hash),
  UNIQUE (chain_id, number)                -- two forks can't both be in here
);

CREATE TABLE events (
  chain_id     bigint NOT NULL,
  block_hash   text NOT NULL,
  log_index    integer NOT NULL,
  block_number bigint NOT NULL,
  tx_hash      text NOT NULL,
  contract     text NOT NULL,
  name         text NOT NULL,
  args         jsonb NOT NULL,             -- integers as decimal strings
  PRIMARY KEY (chain_id, block_hash, log_index),
  UNIQUE (chain_id, block_number, log_index),
  FOREIGN KEY (chain_id, block_hash) REFERENCES blocks ON DELETE CASCADE
);

-- What each event did to each account. Balances are sums over this.
CREATE TABLE balance_changes (
  chain_id     bigint NOT NULL,
  block_hash   text NOT NULL,
  log_index    integer NOT NULL,
  part         smallint NOT NULL,
  block_number bigint NOT NULL,
  book         text NOT NULL CHECK (book IN ('token', 'supply', 'staked', 'pending')),
  account      text NOT NULL,
  delta        numeric(78, 0) NOT NULL,
  PRIMARY KEY (chain_id, block_hash, log_index, part),
  FOREIGN KEY (chain_id, block_hash, log_index) REFERENCES events ON DELETE CASCADE
);
CREATE INDEX balance_changes_by_account ON balance_changes (chain_id, account, book, block_number);
CREATE INDEX balance_changes_by_block ON balance_changes (chain_id, block_number);

-- The sums, as of indexed_number. A negative one means we missed an event, so refuse to commit it.
CREATE TABLE balances (
  chain_id bigint NOT NULL,
  book     text NOT NULL,
  account  text NOT NULL,
  amount   numeric(78, 0) NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (chain_id, book, account)
);

-- Everything added and removed, in commit order, for GET /v1/stream.
CREATE TABLE feed (
  seq      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chain_id bigint NOT NULL,
  kind     text NOT NULL CHECK (kind IN ('added', 'removed')),
  event    jsonb NOT NULL
);

CREATE TABLE rollbacks (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chain_id       bigint NOT NULL,
  at             timestamptz NOT NULL DEFAULT now(),
  reason         text NOT NULL CHECK (reason IN ('reorg', 'rewind')),
  common_block   bigint NOT NULL,
  blocks_removed integer NOT NULL,
  events_removed integer NOT NULL
);

-- The one shape an event has outside this database.
CREATE FUNCTION event_json(e events) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'blockNumber', e.block_number, 'blockHash', e.block_hash, 'logIndex', e.log_index,
    'timestamp', (SELECT extract(epoch FROM b.time)::bigint FROM blocks b
                  WHERE b.chain_id = e.chain_id AND b.hash = e.block_hash),
    'txHash', e.tx_hash, 'contract', e.contract, 'name', e.name, 'args', e.args)
$$;
