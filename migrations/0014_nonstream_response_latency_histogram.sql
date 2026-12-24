ALTER TABLE token_usage_model_hourly
    ADD COLUMN successful_response_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE token_usage_model_hourly
    ADD COLUMN response_b0 INTEGER NOT NULL DEFAULT 0;

ALTER TABLE token_usage_model_hourly
    ADD COLUMN response_b1 INTEGER NOT NULL DEFAULT 0;

ALTER TABLE token_usage_model_hourly
    ADD COLUMN response_b2 INTEGER NOT NULL DEFAULT 0;

ALTER TABLE token_usage_model_hourly
    ADD COLUMN response_b3 INTEGER NOT NULL DEFAULT 0;

ALTER TABLE token_usage_model_hourly
    ADD COLUMN response_b4 INTEGER NOT NULL DEFAULT 0;

ALTER TABLE token_usage_model_hourly
    ADD COLUMN response_b5 INTEGER NOT NULL DEFAULT 0;

ALTER TABLE token_usage_model_hourly
    ADD COLUMN response_b6 INTEGER NOT NULL DEFAULT 0;
