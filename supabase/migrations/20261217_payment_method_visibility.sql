-- طرق الدفع القابلة للتحكم من لوحة الإدارة
ALTER TABLE public.site_settings
    ADD COLUMN IF NOT EXISTS payment_visa_enabled boolean NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS payment_deposit_enabled boolean NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS payment_whatsapp_enabled boolean NOT NULL DEFAULT false;
