/**
 * =====================================================================
 * backup-manager.js — سیستم پشتیبان‌گیری/بازیابی فایل SQLite
 * =====================================================================
 * این ماژول مستقل از Electron است (فقط fs/path) تا بتوان منطق آن را
 * جدا از main.js نگه داشت و به‌سادگی تست کرد. مسئولیت‌ها:
 *
 *   - پشتیبان‌گیری زنده (Hot/Online Backup) با استفاده از SQLite Backup
 *     API (متد db.backup() در better-sqlite3) — امن در برابر نوشتن‌های
 *     همزمان، برخلاف کپی خام فایل که می‌تواند فایل ناقص/خراب تولید کند.
 *   - نام‌گذاری استاندارد فایل‌ها: backup-YYYY-MM-DD-HH-MM.db
 *   - نگهداری فقط ۱۰۰ پشتیبان آخر (Prune خودکار پس از هر بکاپ موفق)
 *   - اعتبارسنجی فایل پشتیبان پیش از بازیابی (Validate before restore)
 *   - بازیابی امن: پیش از رونویسی، از وضعیت فعلی یک بکاپ ایمنی گرفته
 *     می‌شود؛ اتصال فعلی بسته، فایل رونویسی، و دیتابیس دوباره باز می‌شود.
 *   - زمان‌بندی پشتیبان‌گیری خودکار هر ۳۰ دقیقه.
 * =====================================================================
 */

'use strict';

const path = require('node:path');
const fs = require('node:fs');

const MAX_BACKUPS = 100;
const AUTO_BACKUP_INTERVAL_MS = 30 * 60 * 1000; // ۳۰ دقیقه

/** الگوی نام فایل پشتیبان: backup-YYYY-MM-DD-HH-MM.db (با پسوند اختیاری -N برای جلوگیری از تداخل) */
const BACKUP_FILE_RE = /^backup-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}(?:-\d+)?\.db$/;

function pad2(n) {
    return String(n).padStart(2, '0');
}

/** قالب‌بندی برچسب زمانی طبق نیازمندی پروژه: YYYY-MM-DD-HH-MM */
function formatTimestamp(date) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}-${pad2(date.getHours())}-${pad2(date.getMinutes())}`;
}

/** ساخت مسیر یکتا برای فایل بکاپ (در صورت گرفتن دو بکاپ در همان دقیقه، از -2 -3 ... استفاده می‌شود) */
function buildUniqueBackupPath(backupsDir, date) {
    const base = `backup-${formatTimestamp(date)}`;
    let candidate = path.join(backupsDir, `${base}.db`);
    let counter = 2;
    while (fs.existsSync(candidate)) {
        candidate = path.join(backupsDir, `${base}-${counter}.db`);
        counter += 1;
    }
    return candidate;
}

/**
 * لیست فایل‌های پشتیبان موجود در پوشه Backups، جدیدترین اول.
 * @returns {Array<{fileName:string, filePath:string, sizeBytes:number, createdAt:string}>}
 */
function listBackups(backupsDir) {
    if (!backupsDir || !fs.existsSync(backupsDir)) return [];
    return fs.readdirSync(backupsDir)
        .filter((name) => BACKUP_FILE_RE.test(name))
        .map((name) => {
            const filePath = path.join(backupsDir, name);
            try {
                const st = fs.statSync(filePath);
                return { fileName: name, filePath, sizeBytes: st.size, createdAt: st.mtime.toISOString() };
            } catch {
                return null;
            }
        })
        .filter(Boolean)
        // نام فایل خودش قابل مرتب‌سازی زمانی است (YYYY-MM-DD-HH-MM)؛ نزولی = جدیدترین اول
        .sort((a, b) => (a.fileName < b.fileName ? 1 : a.fileName > b.fileName ? -1 : 0));
}

/** حذف قدیمی‌ترین پشتیبان‌ها تا فقط `keep` تای آخر باقی بماند. تعداد حذف‌شده را برمی‌گرداند. */
function pruneOldBackups(backupsDir, keep = MAX_BACKUPS) {
    const backups = listBackups(backupsDir); // نزولی: جدیدترین اول
    const toDelete = backups.slice(keep);
    let deleted = 0;
    for (const b of toDelete) {
        try {
            fs.unlinkSync(b.filePath);
            deleted += 1;
        } catch {
            // یک فایل قفل‌شده/غیرقابل حذف نباید باعث توقف کل عملیات شود
        }
    }
    return deleted;
}

/**
 * پشتیبان‌گیری زنده (Online Backup) از دیتابیس فعال به یک فایل جدید در
 * Backups/. از SQLite Backup API استفاده می‌کند (`db.backup()` در
 * better-sqlite3) که با نوشتن‌های همزمان سازگار و اتمیک است — نه یک
 * کپی خام سطح فایل که ممکن است در میانه نوشتن، فایل خراب تولید کند.
 *
 * @param {import('better-sqlite3').Database} dbHandle اتصال زنده فعلی
 * @param {string} backupsDir مسیر پوشه Data/Backups
 * @param {typeof import('./database.js')} dbLayer برای checkpoint/validate/addBackupHistory
 * @param {'startup_backup'|'shutdown_backup'|'auto_backup'|'manual_backup'|'pre_restore_safety'} type
 * @returns {Promise<{success:boolean, filePath?:string, deletedOldBackups?:number, error?:string}>}
 */
async function performBackup(dbHandle, backupsDir, dbLayer, type) {
    if (!dbHandle) {
        return { success: false, error: 'اتصال به پایگاه داده برقرار نیست' };
    }
    if (!fs.existsSync(backupsDir)) fs.mkdirSync(backupsDir, { recursive: true });

    const destPath = buildUniqueBackupPath(backupsDir, new Date());

    try {
        // فلاش کامل WAL پیش از بکاپ تا فایل اصلی همیشه شامل آخرین تراکنش‌ها باشد
        dbLayer.checkpoint();

        await dbHandle.backup(destPath);

        // اعتبارسنجی فایل تازه‌ساخته‌شده — یک بکاپ خراب بدتر از نبود بکاپ است
        const validation = dbLayer.validateDatabaseFile(destPath);
        if (!validation.ok) {
            try { fs.unlinkSync(destPath); } catch { /* ignore */ }
            dbLayer.addBackupHistory(type, destPath, 'failed', `اعتبارسنجی ناموفق: ${validation.issues.join('; ')}`);
            return { success: false, error: `اعتبارسنجی فایل پشتیبان ناموفق بود: ${validation.issues.join('; ')}` };
        }

        dbLayer.addBackupHistory(type, destPath, 'success', '');
        const deletedOldBackups = pruneOldBackups(backupsDir, MAX_BACKUPS);

        return { success: true, filePath: destPath, deletedOldBackups };
    } catch (err) {
        const message = String(err && err.message || err);
        try { dbLayer.addBackupHistory(type, destPath, 'failed', message); } catch { /* ignore secondary failure */ }
        try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch { /* ignore */ }
        return { success: false, error: message };
    }
}

/**
 * بازیابی پایگاه داده از یک فایل پشتیبان انتخاب‌شده. مراحل (به ترتیب
 * اهمیت برای Data Safety):
 *   1) اعتبارسنجی کامل فایل پشتیبان — اگر معتبر نیست، هیچ تغییری روی
 *      دیتابیس زنده اعمال نمی‌شود (نیازمندی: Validate before restore).
 *   2) گرفتن یک بکاپ ایمنی از وضعیت فعلی، دقیقاً پیش از رونویسی — اگر
 *      فایل انتخاب‌شده اشتباه بود، امکان بازگشت وجود دارد.
 *   3) بستن اتصال زنده (الزامی پیش از رونویسی فایل دیتابیس روی دیسک).
 *   4) حذف کنار-فایل‌های WAL/SHM قدیمی + رونویسی فایل دیتابیس.
 *   5) بازگشایی اتصال روی فایل جدید + بررسی صحت پس از بازیابی.
 *
 * @param {string} filePath مسیر فایل پشتیبان انتخاب‌شده توسط کاربر
 * @param {typeof import('./database.js')} dbLayer
 * @param {string} userDataPath app.getPath('userData') — برای reopen
 * @returns {Promise<{success:boolean, data?:object, error?:string}>}
 */
async function restoreBackup(filePath, dbLayer, userDataPath) {
    const validation = dbLayer.validateDatabaseFile(filePath);
    if (!validation.ok) {
        return { success: false, error: `فایل پشتیبان معتبر نیست؛ بازیابی متوقف شد: ${validation.issues.join('; ')}` };
    }

    const paths = dbLayer.getPaths();
    const backupsDir = paths.backupsDir || path.join(userDataPath, 'Data', 'Backups');

    // بکاپ ایمنی از وضعیت فعلی، پیش از هر اقدام مخرب
    const dbHandle = dbLayer.getDbHandle();
    if (dbHandle) {
        await performBackup(dbHandle, backupsDir, dbLayer, 'pre_restore_safety');
    }

    dbLayer.closeDatabase();

    const dbPath = paths.dbPath || path.join(userDataPath, 'Data', 'sarafi.db');
    try {
        for (const suffix of ['-wal', '-shm', '-journal']) {
            const sidecar = dbPath + suffix;
            if (fs.existsSync(sidecar)) fs.unlinkSync(sidecar);
        }
        fs.copyFileSync(filePath, dbPath);
    } catch (err) {
        // حتی اگر رونویسی شکست خورد، تلاش می‌کنیم دیتابیس قبلی را دوباره باز کنیم
        // تا برنامه در وضعیت کاملاً بدون دیتابیس باقی نماند
        try { dbLayer.initDatabase(userDataPath); } catch { /* ignore */ }
        return { success: false, error: `کپی فایل پشتیبان ناموفق بود: ${String(err && err.message || err)}` };
    }

    try {
        dbLayer.initDatabase(userDataPath);
        const integrity = dbLayer.checkIntegrity();
        if (!integrity.ok) {
            dbLayer.logAction('error', 'db:restore:postIntegrityCheckFailed', JSON.stringify(integrity.issues));
        }
        dbLayer.addBackupHistory('restore', filePath, 'success', '');
        const data = dbLayer.loadFullState();
        return { success: true, data };
    } catch (err) {
        return { success: false, error: `بازگشایی پایگاه داده پس از بازیابی ناموفق بود: ${String(err && err.message || err)}` };
    }
}

/**
 * زمان‌بندی پشتیبان‌گیری خودکار هر ۳۰ دقیقه. مقدار بازگشتی توسط
 * clearInterval قابل لغو است (مثلاً هنگام خاموش شدن برنامه).
 * @param {() => import('better-sqlite3').Database|null} getDbHandle
 * @param {() => string} getBackupsDir
 * @param {typeof import('./database.js')} dbLayer
 * @param {number} intervalMs
 */
function scheduleAutoBackups(getDbHandle, getBackupsDir, dbLayer, intervalMs = AUTO_BACKUP_INTERVAL_MS) {
    return setInterval(() => {
        const handle = getDbHandle();
        const dir = getBackupsDir();
        if (!handle || !dir) return;
        performBackup(handle, dir, dbLayer, 'auto_backup').catch((err) => {
            try { dbLayer.logAction('error', 'backup:auto:unhandledError', String(err && err.message || err)); } catch { /* ignore */ }
        });
    }, intervalMs);
}

module.exports = {
    MAX_BACKUPS,
    AUTO_BACKUP_INTERVAL_MS,
    formatTimestamp,
    listBackups,
    pruneOldBackups,
    performBackup,
    restoreBackup,
    scheduleAutoBackups,
};
