-- AvitoParser Multi-Platform Schema (PostgreSQL 17+)
-- Supports shared deduplicated search polling across users and isolated per-chat Telegram delivery.

CREATE TABLE IF NOT EXISTS users (
    id BIGSERIAL PRIMARY KEY,
    telegram_user_id BIGINT UNIQUE NOT NULL,
    username TEXT,
    plan TEXT NOT NULL DEFAULT 'free',
    max_searches INTEGER NOT NULL DEFAULT 10,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS telegram_chats (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    chat_id BIGINT UNIQUE NOT NULL,
    title TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One unique canonical search per (platform, canonical_url), shared by all subscribers.
CREATE TABLE IF NOT EXISTS searches (
    id BIGSERIAL PRIMARY KEY,
    platform TEXT NOT NULL,
    canonical_url TEXT NOT NULL,
    raw_url TEXT NOT NULL,
    interval_sec INTEGER NOT NULL DEFAULT 120,
    next_run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    failures INTEGER NOT NULL DEFAULT 0,
    last_count INTEGER,
    last_error TEXT,
    initialized_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (platform, canonical_url)
);

CREATE INDEX IF NOT EXISTS idx_searches_due ON searches (platform, next_run_at);

CREATE TABLE IF NOT EXISTS subscriptions (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    chat_id BIGINT NOT NULL REFERENCES telegram_chats(chat_id) ON DELETE CASCADE,
    search_id BIGINT NOT NULL REFERENCES searches(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT true,
    priority INTEGER NOT NULL DEFAULT 10,
    stop_words JSONB NOT NULL DEFAULT '[]'::jsonb,
    only_new BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (chat_id, search_id)
);

ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS stop_words JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS only_new BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_subscriptions_active_search
    ON subscriptions (search_id) WHERE enabled = true;

CREATE TABLE IF NOT EXISTS seen_listings (
    search_id BIGINT NOT NULL REFERENCES searches(id) ON DELETE CASCADE,
    external_id TEXT NOT NULL,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_price_text TEXT NOT NULL DEFAULT '',
    last_price_amount BIGINT,
    lowest_price_amount BIGINT,
    price_drop_count INTEGER NOT NULL DEFAULT 0,
    last_price_changed_at TIMESTAMPTZ,
    PRIMARY KEY (search_id, external_id)
);

ALTER TABLE seen_listings ADD COLUMN IF NOT EXISTS last_price_text TEXT NOT NULL DEFAULT '';
ALTER TABLE seen_listings ADD COLUMN IF NOT EXISTS last_price_amount BIGINT;
ALTER TABLE seen_listings ADD COLUMN IF NOT EXISTS lowest_price_amount BIGINT;
ALTER TABLE seen_listings ADD COLUMN IF NOT EXISTS price_drop_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE seen_listings ADD COLUMN IF NOT EXISTS last_price_changed_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS listings (
    id BIGSERIAL PRIMARY KEY,
    platform TEXT NOT NULL,
    external_id TEXT NOT NULL,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    price TEXT NOT NULL,
    location TEXT NOT NULL DEFAULT '',
    seller TEXT NOT NULL DEFAULT '',
    rating TEXT NOT NULL DEFAULT '',
    reviews TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    condition TEXT NOT NULL DEFAULT '',
    completed TEXT NOT NULL DEFAULT '',
    photo_urls JSONB NOT NULL DEFAULT '[]'::jsonb,
    raw_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (platform, external_id)
);

ALTER TABLE listings ADD COLUMN IF NOT EXISTS condition TEXT NOT NULL DEFAULT '';
ALTER TABLE listings ADD COLUMN IF NOT EXISTS completed TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS delivery_jobs (
    id BIGSERIAL PRIMARY KEY,
    subscription_id BIGINT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
    chat_id BIGINT NOT NULL,
    listing_id BIGINT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL DEFAULT 'new',
    event_key TEXT NOT NULL DEFAULT 'new',
    previous_price TEXT NOT NULL DEFAULT '',
    previous_price_amount BIGINT,
    drop_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    telegram_message_id BIGINT,
    has_photo BOOLEAN NOT NULL DEFAULT false,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at TIMESTAMPTZ,
    UNIQUE (chat_id, listing_id, event_key)
);

ALTER TABLE delivery_jobs ADD COLUMN IF NOT EXISTS event_type TEXT NOT NULL DEFAULT 'new';
ALTER TABLE delivery_jobs ADD COLUMN IF NOT EXISTS event_key TEXT NOT NULL DEFAULT 'new';
ALTER TABLE delivery_jobs ADD COLUMN IF NOT EXISTS previous_price TEXT NOT NULL DEFAULT '';
ALTER TABLE delivery_jobs ADD COLUMN IF NOT EXISTS previous_price_amount BIGINT;
ALTER TABLE delivery_jobs ADD COLUMN IF NOT EXISTS drop_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE delivery_jobs ADD COLUMN IF NOT EXISTS upgrade_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE delivery_jobs ADD COLUMN IF NOT EXISTS upgrade_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE delivery_jobs ADD COLUMN IF NOT EXISTS next_upgrade_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE delivery_jobs DROP CONSTRAINT IF EXISTS delivery_jobs_chat_id_listing_id_key;
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'delivery_jobs_chat_id_listing_id_event_key_key'
    ) THEN
        ALTER TABLE delivery_jobs
            ADD CONSTRAINT delivery_jobs_chat_id_listing_id_event_key_key UNIQUE (chat_id, listing_id, event_key);
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_delivery_pending
    ON delivery_jobs (next_attempt_at, id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS platform_cooldowns (
    platform TEXT PRIMARY KEY,
    retry_until TIMESTAMPTZ NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS bot_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS blocked_sellers (
    id BIGSERIAL PRIMARY KEY,
    chat_id BIGINT NOT NULL,
    seller_key TEXT NOT NULL,
    seller_name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (chat_id, seller_key)
);

CREATE INDEX IF NOT EXISTS idx_blocked_sellers_chat ON blocked_sellers (chat_id);
