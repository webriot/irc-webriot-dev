-- Spending a code can free a place only in the hour its email counted against.
-- Codes sent before this migration still work, but have no known hour to refund.
ALTER TABLE password_resets ADD COLUMN counted_since TEXT;
ALTER TABLE memberful_codes ADD COLUMN counted_since TEXT;
ALTER TABLE memberful_connection_codes ADD COLUMN counted_since TEXT;
