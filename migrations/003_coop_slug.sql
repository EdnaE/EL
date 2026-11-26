-- Short name used in the member app's web address, e.g. /app/nama
ALTER TABLE cooperatives ADD COLUMN slug text UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,39}$');
