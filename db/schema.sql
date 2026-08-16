-- =====================================================================
-- schema.sql — Sarafi Financial System (SQLite Schema)
-- =====================================================================
-- این فایل تنها منبع حقیقت (Single Source of Truth) برای ساختار
-- پایگاه داده است. توسط database.js در زمان راه‌اندازی برنامه به‌صورت
-- خودکار روی فایل دیتابیس اجرا می‌شود (idempotent — همه دستورات با
-- IF NOT EXISTS نوشته شده‌اند تا اجرای مجدد آن‌ها روی یک دیتابیس موجود
-- کاملاً بی‌خطر باشد).
--
-- نکات فنی:
--  - PRAGMA های journal_mode=WAL و foreign_keys=ON در database.js (نه
--    اینجا) روی هر Connection تنظیم می‌شوند، چون PRAGMA حالت اتصال است
--    و در فایل .sql ذخیره نمی‌ماند.
--  - تمام کلیدهای اصلی (id) از نوع TEXT هستند تا با شناسه‌های تولیدشده
--    در لایه‌ی Renderer (مثل 'c_' + Date.now()) که پیش از این نسخه هم
--    استفاده می‌شدند سازگار بمانند — منطق تولید ID تغییر نکرده است.
-- =====================================================================

-- ----- مشتریان -----
CREATE TABLE IF NOT EXISTS customers (
    id          TEXT PRIMARY KEY,
    code        INTEGER NOT NULL UNIQUE,
    name        TEXT NOT NULL,
    type        TEXT NOT NULL DEFAULT 'عادی',
    phone       TEXT NOT NULL DEFAULT '',
    address     TEXT NOT NULL DEFAULT '',
    active      INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_customers_active ON customers(active);
CREATE INDEX IF NOT EXISTS idx_customers_name   ON customers(name);

-- ----- تراکنش‌های دفتر مشتری -----
CREATE TABLE IF NOT EXISTS transactions (
    id              TEXT PRIMARY KEY,
    customer_id     TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    date            TEXT NOT NULL,
    type            TEXT NOT NULL,
    currency        TEXT NOT NULL,
    amount          REAL NOT NULL CHECK (amount >= 0),
    desc            TEXT NOT NULL DEFAULT '',
    voucher_num     TEXT NOT NULL DEFAULT '',
    remittance_num  TEXT NOT NULL DEFAULT '',
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_transactions_customer  ON transactions(customer_id);
CREATE INDEX IF NOT EXISTS idx_transactions_currency  ON transactions(currency);

-- ----- بیلانس متفرقه (اشخاص خارج از دفتر مشتریان رسمی) -----
CREATE TABLE IF NOT EXISTS temporary_balances (
    id          TEXT PRIMARY KEY,
    date        TEXT NOT NULL,
    name        TEXT NOT NULL,
    type        TEXT NOT NULL,
    currency    TEXT NOT NULL,
    amount      REAL NOT NULL CHECK (amount >= 0),
    desc        TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_temp_name ON temporary_balances(name);

-- ----- عواید و مصارف (سود و زیان دکان) -----
CREATE TABLE IF NOT EXISTS profits (
    id          TEXT PRIMARY KEY,
    date        TEXT NOT NULL,
    type        TEXT NOT NULL,
    currency    TEXT NOT NULL,
    amount      REAL NOT NULL CHECK (amount >= 0),
    desc        TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_profits_type ON profits(type);

-- ----- تنظیمات کلید/مقدار (config، vault، rates، nextVoucherNum) -----
CREATE TABLE IF NOT EXISTS settings (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- ----- ثبت رخدادها (Audit Log) -----
CREATE TABLE IF NOT EXISTS logs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    level       TEXT NOT NULL DEFAULT 'info' CHECK (level IN ('info', 'warn', 'error')),
    action      TEXT NOT NULL,
    details     TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_logs_action     ON logs(action);
CREATE INDEX IF NOT EXISTS idx_logs_created_at ON logs(created_at);

-- ----- تاریخچه پشتیبان‌گیری (Export / Import / Gmail / Backup سیستم فایل) -----
-- نکته: در صورتی که این جدول از قبل (نسخه قدیمی‌تر) با CHECK محدودتری
-- ساخته شده باشد، database.js::migrateBackupHistoryTableIfNeeded آن را
-- به‌صورت خودکار و امن (با حفظ داده) بازسازی می‌کند.
CREATE TABLE IF NOT EXISTS backup_history (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    type        TEXT NOT NULL CHECK (type IN (
                    'export', 'import', 'gmail_backup', 'gmail_restore',
                    'auto_backup', 'manual_backup', 'startup_backup',
                    'shutdown_backup', 'restore', 'pre_restore_safety'
                )),
    file_path   TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL CHECK (status IN ('success', 'failed')),
    message     TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_backup_history_type ON backup_history(type);
