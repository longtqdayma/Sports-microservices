-- =====================================================================
-- VoltGo :: Database per Service (chia theo bounded context)
-- Mỗi service chỉ truy cập DB của chính nó. Không JOIN xuyên service.
-- =====================================================================
CREATE DATABASE voltgo_station;
CREATE DATABASE voltgo_booking;
CREATE DATABASE voltgo_payment;
CREATE DATABASE voltgo_notification;

-- ---------------------------------------------------------------- STATION
\connect voltgo_station

CREATE TABLE stations (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  address       TEXT NOT NULL,
  city          TEXT NOT NULL,
  latitude      DOUBLE PRECISION NOT NULL,
  longitude     DOUBLE PRECISION NOT NULL,
  price_per_kwh INTEGER NOT NULL,
  operator_id   TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','MAINTENANCE','CLOSED')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_stations_city ON stations (city);
CREATE INDEX idx_stations_geo  ON stations (latitude, longitude);

CREATE TABLE connectors (
  id             TEXT PRIMARY KEY,
  station_id     TEXT NOT NULL REFERENCES stations(id) ON DELETE CASCADE,
  code           TEXT NOT NULL,
  connector_type TEXT NOT NULL CHECK (connector_type IN ('CCS2','CHADEMO','TYPE2','GBT')),
  power_kw       INTEGER NOT NULL,
  status         TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN ('AVAILABLE','RESERVED','OCCUPIED','OUT_OF_SERVICE')),
  held_by_booking TEXT,
  hold_expires_at TIMESTAMPTZ,
  version        INTEGER NOT NULL DEFAULT 0,
  UNIQUE (station_id, code)
);
CREATE INDEX idx_connectors_station ON connectors (station_id, status);
CREATE INDEX idx_connectors_hold    ON connectors (hold_expires_at) WHERE status = 'RESERVED';

CREATE TABLE outbox_events (
  event_id       UUID PRIMARY KEY,
  topic          TEXT NOT NULL,
  event_type     TEXT NOT NULL,
  message_key    TEXT,
  payload        JSONB NOT NULL,
  correlation_id TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at   TIMESTAMPTZ
);
CREATE INDEX idx_outbox_unpublished ON outbox_events (created_at) WHERE published_at IS NULL;

INSERT INTO stations VALUES
 ('st_hn_lotte','VoltGo Lotte Center','54 Lieu Giai, Ba Dinh','Hanoi',21.0333,105.8130,4500,'op_voltgo','ACTIVE',NOW()),
 ('st_hn_vinhomes','VoltGo Vinhomes Ocean Park','Gia Lam','Hanoi',20.9950,105.9440,4200,'op_voltgo','ACTIVE',NOW()),
 ('st_hn_aeon','VoltGo Aeon Mall Ha Dong','Duong Noi, Ha Dong','Hanoi',20.9700,105.7480,4800,'op_partner1','ACTIVE',NOW()),
 ('st_sg_landmark','VoltGo Landmark 81','720A Dien Bien Phu, Binh Thanh','Ho Chi Minh',10.7950,106.7220,5000,'op_voltgo','ACTIVE',NOW());

INSERT INTO connectors (id, station_id, code, connector_type, power_kw, status) VALUES
 ('cn_lotte_01','st_hn_lotte','A1','CCS2',120,'AVAILABLE'),
 ('cn_lotte_02','st_hn_lotte','A2','CCS2',120,'AVAILABLE'),
 ('cn_lotte_03','st_hn_lotte','B1','TYPE2',22,'AVAILABLE'),
 ('cn_vin_01','st_hn_vinhomes','A1','CCS2',150,'AVAILABLE'),
 ('cn_vin_02','st_hn_vinhomes','A2','CHADEMO',50,'AVAILABLE'),
 ('cn_aeon_01','st_hn_aeon','A1','CCS2',180,'AVAILABLE'),
 ('cn_aeon_02','st_hn_aeon','A2','TYPE2',22,'AVAILABLE'),
 ('cn_lm_01','st_sg_landmark','A1','CCS2',150,'AVAILABLE'),
 ('cn_lm_02','st_sg_landmark','A2','GBT',60,'OUT_OF_SERVICE');

-- ---------------------------------------------------------------- BOOKING
\connect voltgo_booking

CREATE TABLE bookings (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  user_email      TEXT,
  station_id      TEXT NOT NULL,
  connector_id    TEXT NOT NULL,
  start_at        TIMESTAMPTZ NOT NULL,
  estimated_kwh   NUMERIC(6,2) NOT NULL,
  price_per_kwh   INTEGER NOT NULL,
  amount          INTEGER NOT NULL,
  status          TEXT NOT NULL CHECK (status IN
                    ('PENDING_PAYMENT','CONFIRMED','CANCELLED','EXPIRED','IN_PROGRESS','COMPLETED','REFUNDED')),
  payment_id      TEXT,
  saga_state      TEXT NOT NULL DEFAULT 'CONNECTOR_RESERVED',
  failure_reason  TEXT,
  idempotency_key TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_bookings_user   ON bookings (user_id, created_at DESC);
CREATE INDEX idx_bookings_status ON bookings (status);
CREATE UNIQUE INDEX uq_bookings_idem ON bookings (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE outbox_events (
  event_id       UUID PRIMARY KEY,
  topic          TEXT NOT NULL,
  event_type     TEXT NOT NULL,
  message_key    TEXT,
  payload        JSONB NOT NULL,
  correlation_id TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at   TIMESTAMPTZ
);
CREATE INDEX idx_outbox_unpublished ON outbox_events (created_at) WHERE published_at IS NULL;

CREATE TABLE processed_events (
  event_id       UUID NOT NULL,
  consumer_group TEXT NOT NULL,
  processed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, consumer_group)
);

-- ---------------------------------------------------------------- PAYMENT
\connect voltgo_payment

CREATE TABLE payments (
  id               TEXT PRIMARY KEY,
  booking_id       TEXT NOT NULL,
  user_id          TEXT NOT NULL,
  amount           INTEGER NOT NULL CHECK (amount > 0),
  currency         TEXT NOT NULL DEFAULT 'VND',
  provider         TEXT NOT NULL DEFAULT 'MOMO',
  order_id         TEXT NOT NULL UNIQUE,
  request_id       TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('PENDING','SUCCEEDED','FAILED','EXPIRED','REFUNDED')),
  pay_url          TEXT,
  deeplink         TEXT,
  qr_code_url      TEXT,
  partner_trans_id TEXT,
  result_code      INTEGER,
  result_message   TEXT,
  refunded_amount  INTEGER NOT NULL DEFAULT 0,
  expires_at       TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX uq_payments_active_booking ON payments (booking_id) WHERE status IN ('PENDING','SUCCEEDED');
CREATE INDEX idx_payments_pending ON payments (created_at) WHERE status = 'PENDING';

CREATE TABLE partner_transaction_log (
  id             BIGSERIAL PRIMARY KEY,
  payment_id     TEXT,
  direction      TEXT NOT NULL CHECK (direction IN ('OUTBOUND','INBOUND')),
  operation      TEXT NOT NULL,
  request_body   JSONB,
  response_body  JSONB,
  http_status    INTEGER,
  duration_ms    INTEGER,
  correlation_id TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_ptl_payment ON partner_transaction_log (payment_id, created_at DESC);

CREATE TABLE ipn_receipts (
  dedupe_key  TEXT PRIMARY KEY,   -- sha256(orderId|transId|resultCode)
  order_id    TEXT NOT NULL,
  result_code INTEGER NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE outbox_events (
  event_id       UUID PRIMARY KEY,
  topic          TEXT NOT NULL,
  event_type     TEXT NOT NULL,
  message_key    TEXT,
  payload        JSONB NOT NULL,
  correlation_id TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at   TIMESTAMPTZ
);
CREATE INDEX idx_outbox_unpublished ON outbox_events (created_at) WHERE published_at IS NULL;

CREATE TABLE processed_events (
  event_id       UUID NOT NULL,
  consumer_group TEXT NOT NULL,
  processed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, consumer_group)
);

-- ------------------------------------------------------------ NOTIFICATION
\connect voltgo_notification

CREATE TABLE notifications (
  id         BIGSERIAL PRIMARY KEY,
  user_id    TEXT NOT NULL,
  channel    TEXT NOT NULL,
  template   TEXT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  metadata   JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_notifications_user ON notifications (user_id, created_at DESC);

CREATE TABLE processed_events (
  event_id       UUID NOT NULL,
  consumer_group TEXT NOT NULL,
  processed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, consumer_group)
);
