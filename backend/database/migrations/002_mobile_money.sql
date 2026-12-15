-- MealFlow mobile-money provider fields (MySQL 8+)
USE mealflow;
ALTER TABLE payments
  ADD COLUMN provider_reference VARCHAR(120) NULL AFTER reference,
  ADD COLUMN payer_phone VARCHAR(40) NULL AFTER provider_reference,
  ADD COLUMN provider_status VARCHAR(40) NULL AFTER payer_phone,
  ADD COLUMN provider_response JSON NULL AFTER provider_status,
  ADD UNIQUE KEY uq_payment_provider_reference (method, provider_reference);
