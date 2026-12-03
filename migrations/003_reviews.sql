-- Recenze z Google (Places API). Synchronizace běží na pozadí; správce může jednotlivé recenze na webu skrýt.
CREATE TABLE reviews (
  id            bigserial PRIMARY KEY,
  source        text NOT NULL DEFAULT 'google' CHECK (source IN ('google')),
  external_id   text NOT NULL,                     -- identifikátor recenze u Googlu (places/…/reviews/…)
  author_name   text NOT NULL DEFAULT '',
  author_url    text NOT NULL DEFAULT '',
  author_photo  text NOT NULL DEFAULT '',
  rating        smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
  body          text NOT NULL DEFAULT '',
  review_url    text NOT NULL DEFAULT '',
  published_at  timestamptz,
  is_visible    boolean NOT NULL DEFAULT true,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source, external_id)
);
CREATE INDEX reviews_public ON reviews (published_at DESC) WHERE is_visible;

-- Souhrn místa (jediný řádek): hodnocení, počet recenzí, odkaz na Mapy, stav poslední synchronizace.
CREATE TABLE review_place (
  id           smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  place_id     text NOT NULL DEFAULT '',
  place_name   text NOT NULL DEFAULT '',
  place_address text NOT NULL DEFAULT '',
  rating       real,
  total        integer,
  maps_url     text NOT NULL DEFAULT '',
  synced_at    timestamptz,
  last_error   text NOT NULL DEFAULT ''
);
INSERT INTO review_place (id) VALUES (1);
