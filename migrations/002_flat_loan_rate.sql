-- Loan interest is a flat percentage of the principal for the whole loan, entered on each application
-- (not a yearly rate). Example: ₦100,000 at 10% → ₦10,000 interest whatever the tenor.
ALTER TABLE loans RENAME COLUMN interest_rate TO flat_rate_pct;
ALTER TABLE loans RENAME CONSTRAINT loans_interest_rate_check TO loans_flat_rate_pct_check;
ALTER TABLE loans ADD CONSTRAINT loans_flat_rate_pct_max CHECK (flat_rate_pct <= 100);
COMMENT ON COLUMN loans.flat_rate_pct IS 'Flat interest as % of principal for the whole loan, set on the application';
