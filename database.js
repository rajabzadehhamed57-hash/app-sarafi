/**
 * =====================================================================
 * database.js — لایه دسترسی به داده (SQLite) — Electron Main Process
 * =====================================================================
 * تنها نقطه دسترسی برنامه به داده‌های دائمی (Persistent Data). این
 * ماژول جایگزین کامل localStorage است: هیچ بخش دیگری از برنامه اجازه
 * ندارد مستقیماً به فایل دیتابیس دسترسی داشته باشد؛ همه‌چیز باید از
 * طریق توابع صادرشده همین فایل (که در main.js پشت کانال‌های IPC
 * قرار می‌گیرند) انجام شود.
 *
 * ویژگی‌های اجباری پیاده‌سازی‌شده:
 *   1) مقداردهی اولیه خودکار دیتابیس (initDatabase) — در صورت نبود
 *      فایل دیتابیس یا جداول، به‌صورت خودکار از schema.sql ساخته می‌شوند.
 *   2) حالت WAL (Write-Ahead Logging) فعال است.
 *   3) کلیدهای خارجی (Foreign Keys) فعال است.
 *   4) تمام کوئری‌ها Prepared Statement هستند (bind شده و کش‌شده).
 *   5) تمام عملیات نوشتن (Insert/Update/Delete) داخل Transaction اجرا
 *      می‌شوند (db.transaction) — یا کامل انجام می‌شوند یا هیچ‌کدام.
 *   6) ساختار پوشه‌ای Data/ (فایل دیتابیس) و Data/Backups/ (پشتیبان‌ها)
 *      به‌صورت خودکار ساخته می‌شود؛ نصب‌های قدیمی‌تر (که sarafi.db را
 *      مستقیماً داخل userData داشتند) به‌صورت خودکار به Data/ منتقل
 *      می‌شوند (migrateLegacyDbLocation).
 *   7) بررسی صحت پایگاه داده (PRAGMA integrity_check / foreign_key_check)
 *      در هر راه‌اندازی + به‌صورت دستی از تنظیمات.
 *   8) WAL Checkpoint صریح پیش از هر پشتیبان‌گیری/خاموش‌شدن برای
 *      اطمینان از این‌که فایل اصلی دیتابیس همیشه شامل آخرین داده است.
 *
 * ساختار جداول: customers, transactions, temporary_balances, profits,
 * settings, logs, backup_history  (تعریف کامل در db/schema.sql)
 * =====================================================================
 */

'use strict';

const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');

/** @type {import('better-sqlite3').Database|null} */
let db = null;

/** کش Prepared Statement ها (پس از اولین ساخت، دوباره ساخته نمی‌شوند) */
const stmt = {};

/** مسیرهای فعلی (پس از initDatabase مقداردهی می‌شوند) */
const paths = {
    userDataPath: null,
    dataDir: null,
    backupsDir: null,
    dbPath: null,
};

// =====================================================================
// مقداردهی اولیه
// =====================================================================

/**
 * نصب‌های قدیمی‌تر این برنامه فایل sarafi.db را مستقیماً داخل
 * userData/ ذخیره می‌کردند. این تابع یک‌بار، پیش از باز کردن اتصال
 * جدید، فایل (و کنار-فایل‌های WAL/SHM آن در صورت وجود) را به مسیر
 * جدید Data/ منتقل می‌کند تا هیچ داده‌ای از کاربران قدیمی گم نشود.
 */
function migrateLegacyDbLocation(userDataPath, dataDir, dbPath) {
    const legacyDbPath = path.join(userDataPath, 'sarafi.db');
    if (fs.existsSync(dbPath) || !fs.existsSync(legacyDbPath)) return;

    for (const suffix of ['', '-wal', '-shm', '-journal']) {
        const src = legacyDbPath + suffix;
        const dest = dbPath + suffix;
        if (fs.existsSync(src)) {
            fs.renameSync(src, dest);
        }
    }
}

/**
 * راه‌اندازی خودکار پایگاه داده:
 *  - ساخت ساختار پوشه Data/ و Data/Backups/ (در صورت نبود)
 *  - انتقال خودکار فایل دیتابیس نصب‌های قدیمی (در صورت وجود)
 *  - باز کردن/ساخت فایل دیتابیس sarafi.db
 *  - فعال‌سازی PRAGMA های ضروری (WAL + Foreign Keys + busy_timeout)
 *  - اجرای schema.sql (CREATE TABLE IF NOT EXISTS ...) برای ساخت
 *    خودکار جداول در اولین اجرای برنامه، یا هر اجرای بعدی به‌صورت بی‌خطر
 *  - مهاجرت خودکار جدول backup_history در صورت نیاز (نیازمندی‌های نو)
 *  - اجرای یک بررسی صحت اولیه (integrity check) و ثبت نتیجه در logs
 *
 * @param {string} userDataPath - مسیر app.getPath('userData')
 * @returns {import('better-sqlite3').Database}
 */
function initDatabase(userDataPath) {
    if (db) return db; // جلوگیری از باز کردن دوباره اتصال

    const dataDir = path.join(userDataPath, 'Data');
    const backupsDir = path.join(dataDir, 'Backups');
    const dbPath = path.join(dataDir, 'sarafi.db');

    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    if (!fs.existsSync(backupsDir)) fs.mkdirSync(backupsDir, { recursive: true });

    migrateLegacyDbLocation(userDataPath, dataDir, dbPath);

    db = new Database(dbPath);

    paths.userDataPath = userDataPath;
    paths.dataDir = dataDir;
    paths.backupsDir = backupsDir;
    paths.dbPath = dbPath;

    // ----- PRAGMA های اجباری (طبق نیازمندی‌های پروژه) -----
    db.pragma('journal_mode = WAL');   // نیازمندی: حالت WAL
    db.pragma('foreign_keys = ON');    // نیازمندی: کلیدهای خارجی فعال
    db.pragma('synchronous = NORMAL'); // امن + سریع، سازگار با WAL (تضمین Crash-Safety در برابر کرش برنامه)
    db.pragma('busy_timeout = 5000');  // جلوگیری از خطای SQLITE_BUSY در نوشتن‌های همزمان (مثلاً حین Backup)
    db.pragma('wal_autocheckpoint = 1000');

    // ----- اجرای خودکار schema.sql (مقداردهی اولیه خودکار) -----
    const schemaPath = path.join(__dirname, 'db', 'schema.sql');
    const schemaSql = fs.readFileSync(schemaPath, 'utf-8');
    db.exec(schemaSql);

    migrateBackupHistoryTableIfNeeded();

    prepareStatements();
    seedDefaultSettingsIfEmpty();

    // ----- بررسی صحت اولیه پایگاه داده در هر راه‌اندازی -----
    try {
        const result = checkIntegrity();
        logAction(result.ok ? 'info' : 'error', 'db:startup:integrityCheck',
            result.ok ? 'OK' : JSON.stringify(result.issues));
    } catch (err) {
        // اگر خود بررسی صحت هم شکست بخورد، برنامه نباید کرش کند؛ فقط ثبت می‌شود
        try { logAction('error', 'db:startup:integrityCheck:failed', String(err && err.message || err)); } catch { /* ignore */ }
    }

    return db;
}

/**
 * نصب‌های قدیمی‌تر جدول backup_history را با محدودیت CHECK قدیمی‌تری
 * ساخته بودند که مقادیر جدید type (مثل manual_backup/startup_backup/
 * shutdown_backup/restore/pre_restore_safety) را نمی‌پذیرفت. این تابع
 * ساختار فعلی جدول را با schema.sql مقایسه می‌کند و در صورت نیاز،
 * جدول را (با حفظ کامل داده‌های موجود، درون یک Transaction) بازسازی
 * می‌کند. کاملاً idempotent است — روی نصب‌های تازه یا از قبل مهاجرت‌شده
 * هیچ کاری انجام نمی‌دهد.
 */
function migrateBackupHistoryTableIfNeeded() {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'backup_history'").get();
    if (!row || !row.sql) return; // جدول هنوز وجود ندارد؛ schema.sql آن را همین الان ساخته
    if (row.sql.includes('manual_backup')) return; // از قبل نسخه جدید است

    const migrate = db.transaction(() => {
        db.exec(`
            ALTER TABLE backup_history RENAME TO backup_history_legacy;

            CREATE TABLE backup_history (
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

            INSERT INTO backup_history (id, type, file_path, status, message, created_at)
                SELECT id, type, file_path, status, message, created_at FROM backup_history_legacy;

            DROP TABLE backup_history_legacy;

            CREATE INDEX IF NOT EXISTS idx_backup_history_type ON backup_history(type);
        `);
    });
    migrate();
}

function closeDatabase() {
    if (db) {
        try {
            db.pragma('wal_checkpoint(TRUNCATE)');
        } catch { /* در حال بسته شدن؛ خطای checkpoint نباید مانع close شود */ }
        db.close();
        db = null;
    }
}

// =====================================================================
// یکپارچگی / اعتبارسنجی پایگاه داده (Requirement: Integrity checks)
// =====================================================================

/** لیست جداول اصلی که همیشه باید در یک فایل دیتابیس معتبر این برنامه وجود داشته باشند */
const EXPECTED_TABLES = ['customers', 'transactions', 'temporary_balances', 'profits', 'settings', 'logs', 'backup_history'];

/**
 * بررسی کامل صحت پایگاه داده فعال (اتصال جاری):
 *  - PRAGMA integrity_check   → بررسی صفحات/ساختار فیزیکی فایل
 *  - PRAGMA foreign_key_check → بررسی نقض‌های کلید خارجی
 * @returns {{ok: boolean, issues: string[]}}
 */
function checkIntegrity() {
    const issues = [];
    if (!db) return { ok: false, issues: ['اتصال به پایگاه داده برقرار نیست'] };

    const integrityRows = db.pragma('integrity_check');
    const integrityOk = integrityRows.length === 1 && String(integrityRows[0].integrity_check).toLowerCase() === 'ok';
    if (!integrityOk) {
        for (const r of integrityRows) issues.push(`integrity_check: ${JSON.stringify(r)}`);
    }

    const fkRows = db.pragma('foreign_key_check');
    if (fkRows.length > 0) {
        issues.push(`foreign_key_check: ${fkRows.length} نقض یافت شد`);
    }

    for (const table of EXPECTED_TABLES) {
        const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
        if (!exists) issues.push(`جدول مورد انتظار یافت نشد: ${table}`);
    }

    return { ok: issues.length === 0, issues };
}

/**
 * اعتبارسنجی یک فایل دیتابیس مستقل روی دیسک (مثلاً یک فایل پشتیبان)
 * بدون تأثیر روی اتصال فعال برنامه — یک اتصال موقت و فقط‌خواندنی باز
 * می‌شود، بررسی می‌شود، و بلافاصله بسته می‌شود.
 * نیازمندی: «Validate database before restore»
 * @param {string} filePath
 * @returns {{ok: boolean, issues: string[]}}
 */
function validateDatabaseFile(filePath) {
    const issues = [];
    if (!filePath || !fs.existsSync(filePath)) {
        return { ok: false, issues: ['فایل پشتیبان یافت نشد'] };
    }

    let testDb = null;
    try {
        testDb = new Database(filePath, { readonly: true, fileMustExist: true });

        const integrityRows = testDb.pragma('integrity_check');
        const integrityOk = integrityRows.length === 1 && String(integrityRows[0].integrity_check).toLowerCase() === 'ok';
        if (!integrityOk) {
            for (const r of integrityRows) issues.push(`integrity_check: ${JSON.stringify(r)}`);
        }

        for (const table of EXPECTED_TABLES) {
            const exists = testDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
            if (!exists) issues.push(`جدول مورد انتظار یافت نشد: ${table}`);
        }
    } catch (err) {
        issues.push(`فایل یک پایگاه داده SQLite معتبر نیست: ${String(err && err.message || err)}`);
    } finally {
        try { if (testDb) testDb.close(); } catch { /* ignore */ }
    }

    return { ok: issues.length === 0, issues };
}

/** فلاش کامل WAL به فایل اصلی دیتابیس — پیش از هر Backup/Shutdown اجرا می‌شود */
function checkpoint() {
    if (!db) return;
    db.pragma('wal_checkpoint(TRUNCATE)');
}

/** دسترسی کنترل‌شده به اتصال زنده دیتابیس (برای backup-manager.js — SQLite Online Backup API) */
function getDbHandle() {
    return db;
}

function getPaths() {
    return { ...paths };
}

/** ساخت و کش تمام Prepared Statement های مورد استفاده مکرر برنامه */
function prepareStatements() {
    // customers
    stmt.getCustomers = db.prepare('SELECT * FROM customers ORDER BY code ASC');
    stmt.insertCustomer = db.prepare(`
        INSERT INTO customers (id, code, name, type, phone, address, active)
        VALUES (@id, @code, @name, @type, @phone, @address, @active)
    `);
    stmt.updateCustomer = db.prepare(`
        UPDATE customers
        SET name = @name, type = @type, phone = @phone, address = @address,
            active = @active, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = @id
    `);
    stmt.deleteCustomer = db.prepare('DELETE FROM customers WHERE id = ?');
    stmt.deleteAllCustomers = db.prepare('DELETE FROM customers');

    // transactions
    stmt.getTransactions = db.prepare('SELECT * FROM transactions ORDER BY created_at ASC');
    stmt.getTransactionsByCustomer = db.prepare('SELECT * FROM transactions WHERE customer_id = ? ORDER BY created_at ASC');
    stmt.insertTransaction = db.prepare(`
        INSERT INTO transactions (id, customer_id, date, type, currency, amount, desc, voucher_num, remittance_num)
        VALUES (@id, @customerId, @date, @type, @currency, @amount, @desc, @voucherNum, @remittanceNum)
    `);
    stmt.updateTransaction = db.prepare(`
        UPDATE transactions
        SET type = @type, currency = @currency, amount = @amount, desc = @desc
        WHERE id = @id
    `);
    stmt.deleteTransaction = db.prepare('DELETE FROM transactions WHERE id = ?');
    stmt.deleteTransactionsByCustomer = db.prepare('DELETE FROM transactions WHERE customer_id = ?');
    stmt.deleteAllTransactions = db.prepare('DELETE FROM transactions');

    // temporary_balances
    stmt.getTemporary = db.prepare('SELECT * FROM temporary_balances ORDER BY created_at ASC');
    stmt.insertTemporary = db.prepare(`
        INSERT INTO temporary_balances (id, date, name, type, currency, amount, desc)
        VALUES (@id, @date, @name, @type, @currency, @amount, @desc)
    `);
    stmt.updateTemporary = db.prepare(`
        UPDATE temporary_balances
        SET name = @name, type = @type, currency = @currency, amount = @amount, desc = @desc
        WHERE id = @id
    `);
    stmt.deleteTemporary = db.prepare('DELETE FROM temporary_balances WHERE id = ?');
    stmt.deleteAllTemporary = db.prepare('DELETE FROM temporary_balances');

    // profits
    stmt.getProfits = db.prepare('SELECT * FROM profits ORDER BY created_at ASC');
    stmt.insertProfit = db.prepare(`
        INSERT INTO profits (id, date, type, currency, amount, desc)
        VALUES (@id, @date, @type, @currency, @amount, @desc)
    `);
    stmt.updateProfit = db.prepare(`
        UPDATE profits
        SET type = @type, currency = @currency, amount = @amount, desc = @desc
        WHERE id = @id
    `);
    stmt.deleteProfit = db.prepare('DELETE FROM profits WHERE id = ?');
    stmt.deleteAllProfits = db.prepare('DELETE FROM profits');

    // settings
    stmt.getSetting = db.prepare('SELECT value FROM settings WHERE key = ?');
    stmt.getAllSettings = db.prepare('SELECT key, value FROM settings');
    stmt.upsertSetting = db.prepare(`
        INSERT INTO settings (key, value, updated_at)
        VALUES (@key, @value, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);

    // logs
    stmt.insertLog = db.prepare(`
        INSERT INTO logs (level, action, details) VALUES (@level, @action, @details)
    `);
    stmt.getRecentLogs = db.prepare('SELECT * FROM logs ORDER BY id DESC LIMIT ?');

    // backup_history
    stmt.insertBackupHistory = db.prepare(`
        INSERT INTO backup_history (type, file_path, status, message)
        VALUES (@type, @filePath, @status, @message)
    `);
    stmt.getBackupHistory = db.prepare('SELECT * FROM backup_history ORDER BY id DESC LIMIT ?');
}

/** مقداردهی اولیه ردیف‌های پیش‌فرض settings در صورت خالی بودن دیتابیس تازه‌ساز */
function seedDefaultSettingsIfEmpty() {
    const existing = stmt.getAllSettings.all();
    if (existing.length > 0) return;

    const defaults = {
        config: {
            companyName: 'تیمورشاهی',
            address: 'هرات، افغانستان',
            phone: '',
            logoData: '',
            theme: 'dark',
            language: 'fa',
        },
        vault: { USD: 0, AFN: 0, AED: 0, PKR: 0, IRT: 0 },
        rates: { USD: 1.0, AFN: 68.30, AED: 3.67, PKR: 278.00, IRT: 62200 },
        // شماره سند به‌صورت هوشمند از ۱ شروع می‌شود (نه یک عدد ثابت دلخواه).
        // در صورت وجود تراکنش‌های قبلی، loadFullState/App.init به‌صورت
        // خودکار آن را بر اساس بزرگ‌ترین شماره سند موجود تصحیح می‌کند.
        nextVoucherNum: 1,
    };

    const seedTxn = db.transaction(() => {
        for (const [key, value] of Object.entries(defaults)) {
            stmt.upsertSetting.run({ key, value: JSON.stringify(value) });
        }
    });
    seedTxn();
}

// =====================================================================
// نیازمندی 6/7: Prepared Statements + Transactions — CRUD گرانولار
// =====================================================================
// این توابع واحدهای پایه‌ی CRUD واقعی روی هر جدول هستند (هرکدام در یک
// Transaction مستقل). saveFullState در پایین فایل، این واحدها را برای
// همگام‌سازی کامل snapshot استفاده می‌کند تا رفتار «ذخیره کل store در
// یک عملیات» که در نسخه localStorage وجود داشت، حفظ شود — اما اکنون هر
// عملیات واقعاً به‌صورت رابطه‌ای (relational) و تراکنشی روی SQLite
// انجام می‌شود، نه یک بلاب JSON.

const customersApi = {
    list: () => stmt.getCustomers.all().map(rowToCustomer),
    create: (customer) => db.transaction(() => {
        stmt.insertCustomer.run(customerToRow(customer));
        logAction('info', 'customer:create', `id=${customer.id} code=${customer.code}`);
    })(),
    update: (customer) => db.transaction(() => {
        const row = customerToRow(customer);
        stmt.updateCustomer.run({ id: row.id, name: row.name, type: row.type, phone: row.phone, address: row.address, active: row.active });
        logAction('info', 'customer:update', `id=${customer.id}`);
    })(),
    remove: (id) => db.transaction(() => {
        stmt.deleteTransactionsByCustomer.run(id); // پاکسازی صریح (علاوه بر ON DELETE CASCADE)
        stmt.deleteCustomer.run(id);
        logAction('info', 'customer:delete', `id=${id}`);
    })(),
};

const transactionsApi = {
    list: () => stmt.getTransactions.all().map(rowToTransaction),
    listByCustomer: (customerId) => stmt.getTransactionsByCustomer.all(customerId).map(rowToTransaction),
    create: (tx) => db.transaction(() => {
        stmt.insertTransaction.run(transactionToRow(tx));
        logAction('info', 'transaction:create', `id=${tx.id} customerId=${tx.customerId}`);
    })(),
    update: (tx) => db.transaction(() => {
        const row = transactionToRow(tx);
        stmt.updateTransaction.run({ id: row.id, type: row.type, currency: row.currency, amount: row.amount, desc: row.desc });
        logAction('info', 'transaction:update', `id=${tx.id}`);
    })(),
    remove: (id) => db.transaction(() => {
        stmt.deleteTransaction.run(id);
        logAction('info', 'transaction:delete', `id=${id}`);
    })(),
};

const temporaryApi = {
    list: () => stmt.getTemporary.all().map(rowToTemporary),
    create: (t) => db.transaction(() => {
        stmt.insertTemporary.run(temporaryToRow(t));
        logAction('info', 'temporary:create', `id=${t.id}`);
    })(),
    update: (t) => db.transaction(() => {
        const row = temporaryToRow(t);
        stmt.updateTemporary.run({ id: row.id, name: row.name, type: row.type, currency: row.currency, amount: row.amount, desc: row.desc });
        logAction('info', 'temporary:update', `id=${t.id}`);
    })(),
    remove: (id) => db.transaction(() => {
        stmt.deleteTemporary.run(id);
        logAction('info', 'temporary:delete', `id=${id}`);
    })(),
};

const profitsApi = {
    list: () => stmt.getProfits.all().map(rowToProfit),
    create: (p) => db.transaction(() => {
        stmt.insertProfit.run(profitToRow(p));
        logAction('info', 'profit:create', `id=${p.id}`);
    })(),
    update: (p) => db.transaction(() => {
        const row = profitToRow(p);
        stmt.updateProfit.run({ id: row.id, type: row.type, currency: row.currency, amount: row.amount, desc: row.desc });
        logAction('info', 'profit:update', `id=${p.id}`);
    })(),
    remove: (id) => db.transaction(() => {
        stmt.deleteProfit.run(id);
        logAction('info', 'profit:delete', `id=${id}`);
    })(),
};

// =====================================================================
// Settings (config / vault / rates / nextVoucherNum)
// =====================================================================

function getSetting(key, fallback) {
    const row = stmt.getSetting.get(key);
    if (!row) return fallback;
    try {
        return JSON.parse(row.value);
    } catch {
        return fallback;
    }
}

function setSetting(key, value) {
    db.transaction(() => {
        stmt.upsertSetting.run({ key, value: JSON.stringify(value) });
    })();
}

// =====================================================================
// Logs
// =====================================================================

function logAction(level, action, details = '') {
    stmt.insertLog.run({ level, action, details: String(details || '') });
}

function getRecentLogs(limit = 200) {
    return stmt.getRecentLogs.all(limit);
}

// =====================================================================
// Backup History
// =====================================================================

function addBackupHistory(type, filePath, status, message = '') {
    const info = stmt.insertBackupHistory.run({ type, filePath: filePath || '', status, message: message || '' });
    return info.lastInsertRowid;
}

function getBackupHistory(limit = 100) {
    return stmt.getBackupHistory.all(limit);
}

// =====================================================================
// Row <-> Domain object mappers (سازگاری با شکل داده‌ای که Renderer/UI
// همیشه استفاده می‌کرده — camelCase در JS، snake_case در ستون‌های SQL)
// =====================================================================

function rowToCustomer(row) {
    return {
        id: row.id,
        code: row.code,
        name: row.name,
        type: row.type,
        phone: row.phone,
        address: row.address,
        active: !!row.active,
    };
}
function customerToRow(c) {
    return {
        id: c.id,
        code: Number(c.code),
        name: c.name,
        type: c.type || 'عادی',
        phone: c.phone || '',
        address: c.address || '',
        active: c.active === false ? 0 : 1,
    };
}

function rowToTransaction(row) {
    return {
        id: row.id,
        customerId: row.customer_id,
        date: row.date,
        type: row.type,
        currency: row.currency,
        amount: row.amount,
        desc: row.desc,
        voucherNum: row.voucher_num,
        remittanceNum: row.remittance_num,
    };
}
function transactionToRow(t) {
    return {
        id: t.id,
        customerId: t.customerId,
        date: t.date,
        type: t.type,
        currency: t.currency,
        amount: Number(t.amount) || 0,
        desc: t.desc || '',
        voucherNum: t.voucherNum != null ? String(t.voucherNum) : '',
        remittanceNum: t.remittanceNum != null ? String(t.remittanceNum) : '',
    };
}

function rowToTemporary(row) {
    return {
        id: row.id,
        date: row.date,
        name: row.name,
        type: row.type,
        currency: row.currency,
        amount: row.amount,
        desc: row.desc,
    };
}
function temporaryToRow(t) {
    return {
        id: t.id,
        date: t.date,
        name: t.name,
        type: t.type,
        currency: t.currency,
        amount: Number(t.amount) || 0,
        desc: t.desc || '',
    };
}

function rowToProfit(row) {
    return {
        id: row.id,
        date: row.date,
        type: row.type,
        currency: row.currency,
        amount: row.amount,
        desc: row.desc,
    };
}
function profitToRow(p) {
    return {
        id: p.id,
        date: p.date,
        type: p.type,
        currency: p.currency,
        amount: Number(p.amount) || 0,
        desc: p.desc || '',
    };
}

// =====================================================================
// Full-state Load / Save
// =====================================================================
// این دو تابع معادل مستقیم loadFromLocalStorage()/saveToLocalStorage()
// نسخه قبلی هستند تا هیچ منطقی در app.js بازطراحی نشود؛ تنها تفاوت این
// است که اکنون به‌جای یک بلاب JSON در localStorage، داده در جداول
// رابطه‌ای SQLite (با Prepared Statements و درون یک Transaction واحد)
// خوانده/نوشته می‌شود.

/**
 * خواندن کامل وضعیت برنامه از SQLite و بازسازی همان شکل شیء `store`
 * که app.js انتظار دارد.
 */
function loadFullState() {
    const defaultConfig = {
        companyName: 'تیمورشاهی', address: 'هرات، افغانستان', phone: '',
        logoData: '', theme: 'dark', language: 'fa',
    };
    const defaultVault = { USD: 0, AFN: 0, AED: 0, PKR: 0, IRT: 0 };
    const defaultRates = { USD: 1.0, AFN: 68.30, AED: 3.67, PKR: 278.00, IRT: 62200 };

    return {
        config: getSetting('config', defaultConfig),
        customers: customersApi.list(),
        transactions: transactionsApi.list(),
        temporary: temporaryApi.list(),
        profits: profitsApi.list(),
        vault: getSetting('vault', defaultVault),
        rates: getSetting('rates', defaultRates),
        nextVoucherNum: getSetting('nextVoucherNum', 1),
    };
}

/**
 * نوشتن کامل وضعیت برنامه (snapshot کامل store) در SQLite، به‌صورت
 * کاملاً تراکنشی (Requirement 7: Transactions for all writes):
 * یا همه‌ی جداول با موفقیت به‌روزرسانی می‌شوند یا هیچ‌کدام (Atomic).
 * راهبرد: پاک‌سازی کامل جداول آرایه‌ای + درج مجدد از روی state فعلی —
 * دقیقاً همان معنایی که «بازنویسی کامل بلاب» در localStorage داشت،
 * با این تفاوت که اینجا هر ردیف با Prepared Statement مجزا درج می‌شود.
 *
 * @param {object} state - شکل کامل store (config, customers, transactions, temporary, profits, vault, rates, nextVoucherNum)
 * @returns {{success: boolean, error?: string}}
 */
function saveFullState(state) {
    try {
        const runAll = db.transaction((s) => {
            stmt.deleteAllTransactions.run();
            stmt.deleteAllCustomers.run();
            stmt.deleteAllTemporary.run();
            stmt.deleteAllProfits.run();

            for (const c of (s.customers || [])) {
                stmt.insertCustomer.run(customerToRow(c));
            }
            for (const t of (s.transactions || [])) {
                stmt.insertTransaction.run(transactionToRow(t));
            }
            for (const t of (s.temporary || [])) {
                stmt.insertTemporary.run(temporaryToRow(t));
            }
            for (const p of (s.profits || [])) {
                stmt.insertProfit.run(profitToRow(p));
            }

            stmt.upsertSetting.run({ key: 'config', value: JSON.stringify(s.config || {}) });
            stmt.upsertSetting.run({ key: 'vault', value: JSON.stringify(s.vault || {}) });
            stmt.upsertSetting.run({ key: 'rates', value: JSON.stringify(s.rates || {}) });
            stmt.upsertSetting.run({ key: 'nextVoucherNum', value: JSON.stringify(s.nextVoucherNum || 1) });

            stmt.insertLog.run({
                level: 'info',
                action: 'state:save',
                details: `customers=${(s.customers || []).length} transactions=${(s.transactions || []).length} temporary=${(s.temporary || []).length} profits=${(s.profits || []).length}`,
            });
        });

        runAll(state);
        return { success: true };
    } catch (err) {
        try {
            stmt.insertLog.run({ level: 'error', action: 'state:save:failed', details: String(err && err.message || err) });
        } catch { /* ignore secondary logging failure */ }
        return { success: false, error: String(err && err.message || err) };
    }
}

module.exports = {
    initDatabase,
    closeDatabase,
    loadFullState,
    saveFullState,
    customers: customersApi,
    transactions: transactionsApi,
    temporary: temporaryApi,
    profits: profitsApi,
    getSetting,
    setSetting,
    logAction,
    getRecentLogs,
    addBackupHistory,
    getBackupHistory,
    // ----- افزوده‌شده برای سیستم پشتیبان‌گیری/یکپارچگی -----
    checkIntegrity,
    validateDatabaseFile,
    checkpoint,
    getDbHandle,
    getPaths,
};
