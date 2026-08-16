/**
 * =====================================================================
 * main.js — Electron Main Process
 * =====================================================================
 * سیستم مالی صرافی — نسخه دسکتاپ (Electron)
 *
 * این فایل مسئول موارد زیر است:
 *  - ایجاد پنجره اصلی برنامه (BrowserWindow) با تنظیمات امنیتی استاندارد
 *  - مدیریت چرخه‌ی حیات برنامه (ready / activate / window-all-closed)
 *  - ثبت کانال‌های IPC پایه (handshake امن بین Renderer و Main)
 *  - سخت‌گیری امنیتی: جلوگیری از باز شدن پنجره‌های جدید ناخواسته،
 *    جلوگیری از ناوبری به آدرس‌های خارجی، غیرفعال‌سازی منوی پیش‌فرض
 *    در build نهایی (اختیاری) و اعمال Content-Security-Policy
 *
 * نکته مهم: منطق حسابداری/محاسباتی برنامه هیچ تغییری نکرده است.
 * این فایل صرفاً «پوسته» دسکتاپ (Shell) را روی همان index.html /
 * css/style.css / js/app.js موجود سوار می‌کند.
 * =====================================================================
 */

'use strict';

const { app, BrowserWindow, shell, ipcMain, Menu, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const dns = require('node:dns');
const db = require('./database.js');
const backupManager = require('./backup-manager.js');

/**
 * nodemailer به‌صورت lazy بارگذاری می‌شود (نه در بالای فایل) تا اگر به هر
 * دلیل (مثلاً فراموش شدن npm install پس از دریافت این بروزرسانی) این
 * ماژول نصب نباشد، کل برنامه (حتی بخش‌های دیگر) از کار نیفتد؛ فقط
 * کانال IPC مربوط به بکاپ جیمیل خطای واضح برمی‌گرداند.
 */
function getNodemailer() {
    try {
        return require('nodemailer');
    } catch (err) {
        return null;
    }
}

// ===== ثابت‌ها =====
const IS_DEV = !app.isPackaged;
const APP_ROOT = __dirname;

/** مرجع پنجره اصلی (برای جلوگیری از Garbage Collection) */
let mainWindow = null;

// حافظه‌ی موقت (فقط برای طول عمر برنامه) برای نتیجه‌ی تشخیص خودکار
// پرینتر حرارتی XP-80C — نگاه کنید به توضیح داخل print:htmlDocument
let cachedThermalPrinterName;
let printerLookupDone = false;

/** شناسه setInterval پشتیبان‌گیری خودکار هر ۳۰ دقیقه (برای لغو هنگام خروج) */
let autoBackupIntervalId = null;

/** جلوگیری از اجرای مجدد منطق خروج در صورت فراخوانی چندباره app.quit() */
let isQuittingGracefully = false;

/**
 * قفل ساده (Mutex) برای جلوگیری از اجرای همزمان دو عملیات پشتیبان‌گیری/
 * بازیابی (مثلاً برخورد تیک زمان‌بند ۳۰ دقیقه‌ای با کلیک «پشتیبان‌گیری
 * دستی» یا «بازیابی» کاربر). بدون این قفل، بازیابی می‌تواند در میانه
 * یک Backup ناتمام، اتصال دیتابیس را ببندد/دوباره باز کند و باعث خطا/
 * وضعیت ناسازگار شود.
 */
let backupOperationInProgress = false;

async function withBackupLock(fn) {
    if (backupOperationInProgress) {
        return { success: false, error: 'یک عملیات پشتیبان‌گیری/بازیابی دیگر در حال انجام است؛ لطفاً کمی صبر کنید و دوباره تلاش کنید.' };
    }
    backupOperationInProgress = true;
    try {
        return await fn();
    } finally {
        backupOperationInProgress = false;
    }
}

/** انتظار کوتاه برای آزاد شدن قفل پشتیبان‌گیری (مثلاً پیش از بکاپ خروج، اگر یک بکاپ دستی/خودکار همزمان در حال اجراست) */
function waitForBackupLockFree(timeoutMs = 10000) {
    const start = Date.now();
    return new Promise((resolve) => {
        const check = () => {
            if (!backupOperationInProgress || Date.now() - start > timeoutMs) {
                resolve();
                return;
            }
            setTimeout(check, 100);
        };
        check();
    });
}

/**
 * ایجاد پنجره اصلی برنامه با تنظیمات امنیتی توصیه‌شده توسط Electron:
 *   - contextIsolation: true   → جداسازی کامل context صفحه و preload
 *   - nodeIntegration: false   → عدم دسترسی صفحه به ماژول‌های Node.js
 *   - sandbox: true            → اجرای renderer در sandbox سیستم‌عامل
 *   - webSecurity: true        → فعال بودن Same-Origin Policy / CSP
 *   - preload مشخص و محدود     → تنها API کنترل‌شده در دسترس صفحه است
 */
function createMainWindow() {
    mainWindow = new BrowserWindow({
        width: 1366,
        height: 860,
        minWidth: 1024,
        minHeight: 640,
        title: 'سیستم مالی صرافی',
        backgroundColor: '#0a0e17', // هم‌راستا با تم پیش‌فرض (dark) در css/style.css
        show: false, // تا آماده شدن کامل صفحه نمایش داده نشود (جلوگیری از فلش سفید)
        autoHideMenuBar: true, // نوار منوی پیش‌فرض Electron مخفی شود (UI بازطراحی نمی‌شود)
        webPreferences: {
            preload: path.join(APP_ROOT, 'preload.js'),
            contextIsolation: true,      // الزامی: جداسازی محیط اجرای preload از صفحه
            nodeIntegration: false,      // الزامی: عدم دسترسی مستقیم صفحه به Node.js
            sandbox: true,               // الزامی: اجرای renderer در sandbox
            webSecurity: true,           // الزامی: اعمال Same-Origin Policy
            allowRunningInsecureContent: false,
            spellcheck: false,
            devTools: IS_DEV,            // ابزارهای توسعه فقط در حالت توسعه فعال باشند
        },
    });

    // حذف کامل منوی پیش‌فرض برنامه (بازطراحی UI انجام نمی‌شود؛ فقط منوی
    // پیش‌فرض Electron که بخشی از UI طراحی‌شده نیست، حذف می‌شود)
    Menu.setApplicationMenu(null);

    mainWindow.loadFile(path.join(APP_ROOT, 'index.html'));

    mainWindow.once('ready-to-show', () => {
        mainWindow.show();
    });

    // ----- سخت‌گیری‌های امنیتی برای پنجره -----

    // 1) جلوگیری از باز شدن پنجره‌های جدید Electron توسط window.open()
    //    چاپ فیش/سند/گزارش دیگر با window.open('', '_blank') انجام
    //    نمی‌شود (به دلیل مسدود شدن اسکریپت درون‌خطی توسط CSP، به کانال
    //    IPC print:htmlDocument منتقل شد — بالاتر در همین فایل). تنها
    //    استفاده باقی‌مانده از window.open در Renderer، لینک واتساپ
    //    (یک آدرس https خارجی) است که در مرورگر پیش‌فرض سیستم باز
    //    می‌شود؛ بنابراین هیچ پنجره Electron جدیدی مجاز نیست.
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        // آدرس‌های http/https خارجی (مثلاً لینک واتساپ) در مرورگر پیش‌فرض
        // سیستم باز می‌شوند، نه در یک پنجره‌ی جدید Electron
        if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
            shell.openExternal(url);
        }
        return { action: 'deny' };
    });

    // 2) جلوگیری از ناوبری (navigation) پنجره اصلی به هر آدرسی به‌جز
    //    فایل‌های محلی خود برنامه
    mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
        const targetPath = safeFileUrlToPath(targetUrl);
        const indexPath = path.join(APP_ROOT, 'index.html');
        if (targetPath !== indexPath) {
            event.preventDefault();
        }
    });

    mainWindow.on('closed', () => {
        mainWindow = null;
    });

    // [برطرف شد] «بعد از نمایش یک خطا (alert)، فیلدهای فرم دیگر با کلیک
    // انتخاب نمی‌شوند تا وقتی کاربر به برنامه‌ی دیگری برود و برگردد»:
    // این یک رفتار شناخته‌شده در Electron/Chromium است — گاهی پس از
    // نمایش یک دیالوگ بومی (مثل window.alert در Renderer)، وضعیت
    // «فوکوس داخلی» webContents با وضعیت واقعی فوکوس پنجره در سیستم‌عامل
    // ناهماهنگ می‌شود؛ رفتن به برنامه‌ی دیگر و برگشتن، یک چرخه‌ی کامل
    // blur→focus ایجاد می‌کند که این ناهماهنگی را به‌طور تصادفی برطرف
    // می‌کند. راه‌حل: هر بار که پنجره‌ی اصلی از سیستم‌عامل فوکوس واقعی
    // می‌گیرد (چه با کلیک روی برنامه، چه با بسته‌شدن یک دیالوگ)، صریحاً
    // webContents.focus() نیز فراخوانی می‌شود تا این هماهنگی همیشه به‌روز
    // بماند و کاربر هرگز مجبور به رفتن به برنامه‌ی دیگر نشود.
    mainWindow.on('focus', () => {
        try {
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.focus();
            }
        } catch { /* ignore */ }
    });

    return mainWindow;
}

/** تبدیل امن file:// URL به مسیر فایل سیستم برای مقایسه (بدون throw) */
function safeFileUrlToPath(fileUrl) {
    try {
        const u = new URL(fileUrl);
        if (u.protocol !== 'file:') return null;
        return decodeURIComponent(u.pathname);
    } catch {
        return null;
    }
}

// ===== IPC: کانال‌های پایه (Handshake / اطلاعات محیط اجرا) =====
ipcMain.handle('app:getVersion', () => app.getVersion());
ipcMain.handle('app:getPlatformInfo', () => ({
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
}));

/**
 * خروج واقعی از برنامه (دکمه «خروج و ذخیره اطلاعات» در Renderer).
 * Renderer پیش از فراخوانی این کانال، ذخیره‌سازی صریح state را از
 * طریق db:saveState انجام می‌دهد؛ فراخوانی app.quit() در ادامه باعث
 * می‌شود هندلر before-quit (بالاتر در همین فایل) یک بکاپ نهایی
 * shutdown_backup نیز بگیرد و در نهایت پنجره/برنامه واقعاً بسته شود.
 * بدون این کانال، Renderer هیچ راهی برای بستن واقعی پنجره Electron
 * ندارد (window.close() از preload در دسترس نیست).
 */
ipcMain.handle('app:quit', () => {
    app.quit();
    return { success: true };
});

// ===== IPC: پایگاه داده (SQLite) — تنها لایه ماندگاری برنامه =====
// این کانال‌ها تنها راه ارتباط Renderer (js/app.js) با database.js
// هستند. Renderer هرگز مستقیماً به SQLite/فایل‌سیستم دسترسی ندارد
// (contextIsolation + sandbox فعال است)؛ همه‌چیز از اینجا عبور می‌کند.

/** بارگذاری کامل وضعیت برنامه (معادل loadFromLocalStorage قبلی) */
ipcMain.handle('db:loadState', () => {
    try {
        return { success: true, data: db.loadFullState() };
    } catch (err) {
        db.logAction('error', 'state:load:failed', String(err && err.message || err));
        return { success: false, error: String(err && err.message || err) };
    }
});

/** ذخیره کامل وضعیت برنامه (معادل saveToLocalStorage قبلی) — تراکنشی */
ipcMain.handle('db:saveState', (_event, state) => db.saveFullState(state));

/**
 * نسخه همزمان (Sync) ذخیره‌سازی — فقط برای beforeunload استفاده
 * می‌شود، تا پیش از تخریب واقعی پنجره Renderer، نوشتن SQLite حتماً و
 * به‌صورت بلاک‌کننده (نه async/در پس‌زمینه) کامل شده باشد.
 */
ipcMain.on('db:saveStateSync', (event, state) => {
    event.returnValue = db.saveFullState(state);
});

/** ثبت رخداد در جدول logs */
ipcMain.handle('db:log', (_event, level, action, details) => {
    db.logAction(level, action, details);
    return { success: true };
});

/** دریافت آخرین رخدادها (برای دیباگ/پنل مدیریت) */
ipcMain.handle('db:getRecentLogs', (_event, limit) => db.getRecentLogs(limit || 200));

/** ثبت یک رکورد در تاریخچه پشتیبان‌گیری */
ipcMain.handle('db:addBackupHistory', (_event, type, filePath, status, message) =>
    db.addBackupHistory(type, filePath, status, message));

/** دریافت تاریخچه پشتیبان‌گیری */
ipcMain.handle('db:getBackupHistory', (_event, limit) => db.getBackupHistory(limit || 100));

// ===== IPC: پشتیبان‌گیری/بازیابی فایل SQLite (Data/Backups) =====

/** پشتیبان‌گیری دستی فوری (دکمه «پشتیبان‌گیری دستی» در تنظیمات) */
ipcMain.handle('db:backupNow', async () => {
    return withBackupLock(async () => {
        try {
            const paths = db.getPaths();
            return await backupManager.performBackup(db.getDbHandle(), paths.backupsDir, db, 'manual_backup');
        } catch (err) {
            return { success: false, error: String(err && err.message || err) };
        }
    });
});

/** لیست فایل‌های پشتیبان موجود (برای پر کردن لیست بازیابی در UI) */
ipcMain.handle('db:listBackups', () => {
    try {
        const paths = db.getPaths();
        return { success: true, backups: backupManager.listBackups(paths.backupsDir) };
    } catch (err) {
        return { success: false, error: String(err && err.message || err), backups: [] };
    }
});

/**
 * بازیابی از یک فایل پشتیبان مشخص. filePath باید یکی از فایل‌های
 * برگردانده‌شده توسط db:listBackups باشد (کنترل صحت مسیر پیش از انجام
 * هر تغییری روی دیتابیس زنده انجام می‌شود).
 */
ipcMain.handle('db:restoreBackup', async (_event, filePath) => {
    return withBackupLock(async () => {
        try {
            const paths = db.getPaths();
            // اجازه بازیابی فقط از داخل پوشه Backups همین برنامه (جلوگیری از مسیر دلخواه/خطرناک)
            const resolvedTarget = path.resolve(filePath || '');
            const resolvedBackupsDir = path.resolve(paths.backupsDir || '');
            if (!resolvedTarget.startsWith(resolvedBackupsDir + path.sep)) {
                return { success: false, error: 'مسیر فایل پشتیبان نامعتبر است.' };
            }
            return await backupManager.restoreBackup(resolvedTarget, db, app.getPath('userData'));
        } catch (err) {
            return { success: false, error: String(err && err.message || err) };
        }
    });
});

/** بررسی صحت کامل پایگاه داده فعال (integrity_check + foreign_key_check + وجود جداول) */
ipcMain.handle('db:validateDatabase', () => {
    try {
        return { success: true, ...db.checkIntegrity() };
    } catch (err) {
        return { success: false, error: String(err && err.message || err) };
    }
});

/** دریافت مسیرهای فعلی Data/Backups (برای نمایش در UI در صورت نیاز) */
ipcMain.handle('db:getDataPaths', () => {
    try {
        return { success: true, ...db.getPaths() };
    } catch (err) {
        return { success: false, error: String(err && err.message || err) };
    }
});

/**
 * =====================================================================
 * IPC: چاپ فیش/سند/گزارش (فیش مینی‌پرینتر، بیلانس عمومی، خروجی‌های PDF)
 * =====================================================================
 * رویکرد قبلی (Renderer با window.open('', '_blank') یک پنجره خالی
 * می‌ساخت، با document.write محتوا را می‌نوشت و در انتها یک
 * <script> درون‌خطی، مقادیر را در صفحه قرار داده و window.print() را
 * صدا می‌زد) به‌دلیل Content-Security-Policy سخت‌گیرانه صفحه اصلی
 * (script-src 'self') از کار افتاده بود — Chromium سیاست CSP صفحه‌ی
 * گشاینده (Opener) را به پنجره‌های about:blank به ارث می‌برد، بنابراین
 * آن <script> درون‌خطی هرگز اجرا نمی‌شد: نه مقادیر (نام مشتری/مبلغ/...)
 * در فیش نوشته می‌شدند و نه window.print() صدا زده می‌شد. از طرفی، حتی
 * در مواردی که چاپ انجام می‌شد، بستن پنجره با یک setTimeout ثابت
 * (بدون اطلاع از پایان واقعی دیالوگ چاپ ویندوز) می‌توانست باعث بسته
 * شدن پنجره هم‌زمان با باز بودن دیالوگ بومی چاپ شود و روی ویندوز به
 * قفل‌شدن موقت فوکوس/صفحه‌کلید پنجره اصلی برنامه منجر گردد.
 *
 * راه‌حل: کل HTML فیش/گزارش (با تمام مقادیر از پیش در متن HTML جای‌گذاری
 * شده — نه از طریق اسکریپت) از Renderer به اینجا فرستاده می‌شود. اینجا
 * یک BrowserWindow مخفی و ایزوله (بدون preload، بدون اجرای جاوااسکریپت)
 * ساخته می‌شود، محتوا در یک فایل موقت HTML نوشته و با loadFile بارگذاری
 * می‌شود (نه با data: URI — به دلیل زیر)، و تنها پس از اتمام کامل
 * بارگذاری، webContents.print() فراخوانی می‌شود که دیالوگ واقعی چاپ
 * ویندوز/سیستم‌عامل را باز می‌کند. پنجره فقط در callback پایان چاپ (چه
 * موفق، چه لغوشده) بسته می‌شود — نه با یک تایمر حدسی — که از قفل‌شدن
 * صفحه‌کلید پنجره اصلی جلوگیری می‌کند.
 *
 * [برطرف شد] چرا data: URI حذف شد؟ نسخه قبلی محتوا را با
 * loadURL('data:text/html;...,' + encodeURIComponent(html)) بارگذاری
 * می‌کرد. Chromium یک سقف طول ثابت برای هر URL دارد (~۲ مگابایت کاراکتر)؛
 * وقتی کاربر یک لوگوی شرکت (تصویر) در تنظیمات آپلود می‌کند، آن تصویر
 * به‌صورت Base64 مستقیماً داخل همان HTML/URL جای‌گذاری می‌شود و به‌سادگی
 * از این سقف عبور می‌کند — نتیجه‌اش دقیقاً همان خطای
 * «net::ERR_INVALID_URL» است که کاربر گزارش داده (نه فقط برای فیش
 * مینی‌پرینتر با لوگو، بلکه برای هر گزارش/PDF دیگری هم که لوگو دارد).
 * نوشتن HTML در یک فایل موقت و بارگذاری آن با loadFile هیچ محدودیت
 * طولی از این دست ندارد و این کلاس کامل از خطا را ریشه‌ای برطرف می‌کند.
 */
ipcMain.handle('print:htmlDocument', (_event, html) => {
    return new Promise((resolve) => {
        if (typeof html !== 'string' || !html.trim()) {
            resolve({ success: false, error: 'محتوای چاپ خالی است.' });
            return;
        }

        // نوشتن HTML در یک فایل موقت یکتا (به‌جای data: URI) — نگاه کنید
        // به توضیح بالا. پوشه PrintTemp داخل userData ساخته می‌شود اگر
        // وجود نداشته باشد.
        const printTempDir = path.join(app.getPath('userData'), 'PrintTemp');
        let tempFilePath;
        try {
            if (!fs.existsSync(printTempDir)) fs.mkdirSync(printTempDir, { recursive: true });
            tempFilePath = path.join(printTempDir, `print-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.html`);
            fs.writeFileSync(tempFilePath, html, 'utf8');
        } catch (err) {
            resolve({ success: false, error: `ایجاد فایل موقت چاپ ناموفق بود: ${String(err && err.message || err)}` });
            return;
        }

        const cleanupTempFile = () => {
            try { if (tempFilePath && fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath); } catch { /* ignore */ }
        };

        let settled = false;
        const printWin = new BrowserWindow({
            // [برطرف شد] نسخه‌ی قبلی این پنجره را واقعاً و قابل‌مشاهده
            // (با عنوان «پیش‌نمایش چاپ فیش») نمایش می‌داد تا کاربر پیش
            // از چاپ محتوای فیش را ببیند — اما همین یعنی کاربر برای چاپ
            // هر فیش باید از دو پنجره رد می‌شد: این پنجره‌ی پیش‌نمایش، و
            // سپس دیالوگ واقعی چاپ ویندوز. طبق درخواست صریح کاربر (سرعت
            // در چاپ فیش مینی‌پرینتر)، این پنجره اکنون دوباره کاملاً
            // نامرئی (opacity:0) و غیرقابل‌فوکوس (focusable:false) است؛
            // Chromium همچنان یک پاس رندر واقعی روی آن انجام می‌دهد
            // (چون هنوز showInactive() می‌شود، فقط با شفافیت صفر)، پس
            // محتوای فیش صحیح چاپ می‌شود، اما کاربر فقط و فقط دیالوگ
            // بومی چاپ ویندوز را می‌بیند — دقیقاً یک پنجره، نه دو تا.
            width: 480,
            height: 720,
            show: false,
            opacity: 0,
            focusable: false,
            autoHideMenuBar: true,
            skipTaskbar: true,
            modal: false,
            webPreferences: {
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
                javascript: false, // این سند فقط HTML/CSS ایستا است؛ نیازی به اجرای اسکریپت نیست
            },
        });

        const finish = (result) => {
            if (settled) return;
            settled = true;
            resolve(result);
            if (!printWin.isDestroyed()) printWin.close();
            cleanupTempFile();
            // بازگرداندن صریح فوکوس به پنجره اصلی: پس از بسته شدن یک
            // پنجره‌ی فرزند که دیالوگ چاپ بومی سیستم‌عامل را باز کرده
            // بود، تجربه شده که روی ویندوز فوکوس موس/کیبورد به پنجره
            // اصلی برنمی‌گردد تا کاربر روی برنامه کلیک کند (همان مشکل
            // «کلیک چپ موس/کیبورد گاهی کار نمی‌کند» که کاربر گزارش داده
            // بود). یک تلاش فوری + یک تلاش با تاخیر کوتاه (پس از این‌که
            // Chromium واقعاً پنجره فرزند را نابود کرده) این ریسک را
            // برطرف می‌کند؛ setImmediate به‌تنهایی گاهی زودتر از تخریب
            // کامل پنجره فرزند اجرا می‌شود و کافی نیست.
            const restoreFocus = () => {
                try {
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        mainWindow.blur();
                        app.focus({ steal: true });
                        mainWindow.moveTop();
                        mainWindow.focus();
                        mainWindow.webContents.focus();
                    }
                } catch { /* عدم امکان فوکوس نباید باعث خطای دیگری شود */ }
            };
            setImmediate(restoreFocus);
            setTimeout(restoreFocus, 200);
            setTimeout(restoreFocus, 600);
        };

        // اگر به هر دلیلی (مثلاً خطای بارگذاری) رویدادها هرگز فایر نشوند،
        // این تایم‌اوت ایمنی مانع از باز ماندن ابدی Promise می‌شود
        const safetyTimeout = setTimeout(() => finish({ success: false, error: 'زمان بارگذاری سند چاپ به پایان رسید.' }), 15000);

        printWin.webContents.once('did-finish-load', () => {
            clearTimeout(safetyTimeout);
            // پنجره را (نامرئی، بدون فوکوس) نمایش می‌دهیم تا Chromium یک
            // پاس رندر واقعی انجام دهد؛ بدون این کار print() ممکن است
            // صفحه‌ای خالی/بدون محتوا نتیجه دهد.
            printWin.showInactive();
            // یک مکث کوتاه فقط برای تکمیل رندر فونت/جدول — دیگر نیازی به
            // مکث طولانی برای «دیدن پیش‌نمایش توسط کاربر» نیست چون این
            // پنجره کاملاً نامرئی است (طبق توضیح بالا)، پس چاپ سریع‌تر
            // انجام می‌شود.
            setTimeout(async () => {
                if (printWin.isDestroyed()) return;

                // [جدید] تشخیص خودکار پرینتر مینی XP-80C (یا هر پرینتر
                // حرارتی ۸۰ میلی‌متری مشابه) در میان پرینترهای نصب‌شده
                // ویندوز، تا در دیالوگ چاپ از پیش انتخاب‌شده باشد و
                // کاربر مجبور به جستجوی دستی آن نباشد.
                // [برطرف شد] getPrintersAsync() روی برخی سیستم‌ها (به‌خاطر
                // شمارش/پرس‌وجوی درایورهای پرینتر توسط ویندوز) می‌تواند
                // چند ثانیه طول بکشد — دقیقاً همان کندی گزارش‌شده (تا ۵
                // ثانیه) در باز شدن دیالوگ چاپ. این پرس‌وجو حالا فقط
                // «یک‌بار» در کل عمر برنامه اجرا می‌شود (نتیجه در
                // cachedThermalPrinterName ذخیره و در چاپ‌های بعدی
                // بی‌درنگ بازاستفاده می‌شود)، و حتی همان یک‌بار هم حداکثر
                // ۴۰۰ میلی‌ثانیه فرصت دارد؛ اگر تا آن زمان تمام نشود، بدون
                // انتخاب پرینتر خاص و با پرینتر پیش‌فرض سیستم ادامه
                // می‌دهیم تا چاپ هرگز معطل این پرس‌وجو نماند.
                if (!printerLookupDone) {
                    printerLookupDone = true;
                    try {
                        const printers = await Promise.race([
                            printWin.webContents.getPrintersAsync(),
                            new Promise((resolve) => setTimeout(() => resolve(null), 400)),
                        ]);
                        if (printers) {
                            const target = printers.find(p => /xp[\s_-]?80|80c|xprinter|pos[\s_-]?80/i.test(p.name || '') || /xp[\s_-]?80|80c|xprinter|pos[\s_-]?80/i.test(p.displayName || ''));
                            if (target) cachedThermalPrinterName = target.name;
                        }
                    } catch { /* اگر لیست پرینترها در دسترس نبود، از پرینتر پیش‌فرض سیستم استفاده می‌شود */ }
                }

                const printOptions = { silent: false, printBackground: true };
                if (cachedThermalPrinterName) printOptions.deviceName = cachedThermalPrinterName;

                printWin.webContents.print(printOptions, (success, failureReason) => {
                    finish({ success, error: success ? undefined : String(failureReason || '') });
                });
            }, 80);
        });

        printWin.webContents.once('did-fail-load', (_e, code, desc) => {
            clearTimeout(safetyTimeout);
            finish({ success: false, error: `بارگذاری سند چاپ ناموفق بود: ${desc || code}` });
        });

        printWin.loadFile(tempFilePath);
    });
});

/**
 * =====================================================================
 * IPC: بررسی اتصال اینترنت + ارسال واقعی بکاپ روی جیمیل (SMTP)
 * =====================================================================
 * بخش «پشتیبان‌گیری ابری روی جیمیل» پیش‌تر فقط یک پیام نمایشی بود؛ این
 * دو کانال آن را به یک قابلیت واقعی تبدیل می‌کنند:
 *   1) net:checkOnline — یک DNS lookup سریع (نه یک درخواست HTTP سنگین)
 *      به سرورهای Gmail انجام می‌دهد تا معلوم شود «اینترنت وصل است» یا
 *      نه — دقیقاً همان چیزی که پیش از بکاپ خودکار هنگام خروج لازم است.
 *   2) gmail:sendBackup — با استفاده از nodemailer، یک اسنپ‌شات JSON
 *      کامل از اطلاعات (همان فرمت «خروجی دستی») را مستقیماً (بدون
 *      نوشتن فایل موقت روی دیسک) به‌صورت پیوست .json، از طریق SMTP
 *      جیمیل (با Gmail App Password — نه رمز عبور اصلی حساب) به همان
 *      آدرس جیمیل کاربر ارسال می‌کند. [برطرف شد] قبلاً فایل باینری
 *      SQLite (.db) ارسال می‌شد؛ طبق درخواست کاربر اکنون فرمت JSON است.
 */
ipcMain.handle('net:checkOnline', () => {
    return new Promise((resolve) => {
        const timeout = setTimeout(() => resolve({ online: false }), 4000);
        dns.lookup('smtp.gmail.com', (err) => {
            clearTimeout(timeout);
            resolve({ online: !err });
        });
    });
});

ipcMain.handle('gmail:sendBackup', async (_event, email, appPassword, jsonContent, fileName) => {
    if (!email || !String(email).includes('@')) {
        return { success: false, error: 'آدرس جیمیل نامعتبر است.' };
    }
    if (!appPassword) {
        return { success: false, error: 'رمز عبور اپلیکیشن (App Password) جیمیل وارد نشده است.' };
    }
    if (!jsonContent) {
        return { success: false, error: 'هیچ محتوای پشتیبانی برای ارسال یافت نشد.' };
    }

    const nodemailer = getNodemailer();
    if (!nodemailer) {
        return {
            success: false,
            error: 'ماژول nodemailer نصب نیست. لطفاً دستور "npm install" را در پوشه پروژه اجرا کنید و برنامه را دوباره بسازید.',
        };
    }

    const safeFileName = sanitizeFileNameForWindows(fileName || 'backup').replace(/\.json$/i, '') + '.json';

    try {
        const transporter = nodemailer.createTransport({
            service: 'gmail',
            auth: { user: email, pass: appPassword },
        });

        const now = new Date();
        const stamp = now.toLocaleString('fa-IR');
        await transporter.sendMail({
            from: email,
            to: email,
            // [جدید] موضوع ایمیل ثابت نگه داشته می‌شود (بدون تاریخ/ساعت)
            // تا جیمیل ایمیل‌های بعدی را در همان مکالمه (Thread) قبلی
            // گروه‌بندی کند، به‌جای اینکه هر بار یک ایمیل کاملاً جدید و
            // جدا در صندوق ورودی ایجاد شود — دقیقاً طبق درخواست کاربر
            // برای جلوگیری از انباشته شدن فایل‌های زیاد در جیمیل.
            subject: 'پشتیبان سیستم مالی صرافی (آخرین نسخه)',
            text: `این ایمیل به‌صورت خودکار توسط سیستم مالی صرافی ارسال شده و شامل آخرین نسخه پشتیبان کامل (فایل .json) به‌صورت پیوست است.\n\nزمان ارسال: ${stamp}\n\nنکته: این پیام همیشه با همان موضوع ارسال می‌شود تا در جیمیل شما به‌صورت یک مکالمه‌ی واحد نمایش داده شود، نه ایمیل‌های پراکنده‌ی زیاد.`,
            attachments: [{ filename: safeFileName, content: jsonContent, contentType: 'application/json' }],
        });

        return { success: true };
    } catch (err) {
        return { success: false, error: String(err && err.message || err) };
    }
});

/**
 * =====================================================================
 * IPC: تولید PDF واقعی و ذخیره خودکار روی دسکتاپ (بدون دیالوگ چاپ)
 * =====================================================================
 * برخلاف print:htmlDocument (که برای فیش مینی‌پرینتر لازم است دیالوگ
 * واقعی چاپ ویندوز باز شود تا کاربر پرینتر را انتخاب کند)، خروجی‌های
 * گزارش (بیلانس عمومی/متفرقه/عواید و مصارف/صورت‌حساب مشتری) دیگر نیازی
 * به دیالوگ ندارند: کاربر می‌خواهد با یک کلیک، فایل PDF آماده و با نام
 * مشخص مستقیماً روی دسکتاپ ذخیره شود. اینجا از webContents.printToPDF
 * استفاده می‌شود (خروجی مستقیم Buffer یک PDF واقعی، بدون هیچ دیالوگی)
 * و نتیجه با fs.writeFileSync در Desktop کاربر نوشته می‌شود.
 */
function sanitizeFileNameForWindows(name) {
    const cleaned = String(name || '')
        .replace(/[\\/:*?"<>|]/g, '_') // کاراکترهای غیرمجاز در نام فایل ویندوز
        .replace(/\s+/g, ' ')
        .trim();
    return cleaned || 'خروجی';
}

ipcMain.handle('print:saveAsPDF', (_event, html, fileName) => {
    return new Promise((resolve) => {
        if (typeof html !== 'string' || !html.trim()) {
            resolve({ success: false, error: 'محتوای PDF خالی است.' });
            return;
        }

        const printTempDir = path.join(app.getPath('userData'), 'PrintTemp');
        let tempFilePath;
        try {
            if (!fs.existsSync(printTempDir)) fs.mkdirSync(printTempDir, { recursive: true });
            tempFilePath = path.join(printTempDir, `pdf-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.html`);
            fs.writeFileSync(tempFilePath, html, 'utf8');
        } catch (err) {
            resolve({ success: false, error: `ایجاد فایل موقت PDF ناموفق بود: ${String(err && err.message || err)}` });
            return;
        }

        const cleanupTempFile = () => {
            try { if (tempFilePath && fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath); } catch { /* ignore */ }
        };

        let settled = false;
        const pdfWin = new BrowserWindow({
            // همان رفع اشکال «کلیک چپ موس کار نمی‌کند» که در print:htmlDocument
            // بالاتر توضیح داده شد (مختصات خارج از صفحه حذف شد؛ به‌جایش
            // opacity:0 + focusable:false استفاده می‌شود).
            width: 900,
            height: 700,
            show: false,
            opacity: 0,
            focusable: false,
            skipTaskbar: true,
            modal: false,
            webPreferences: {
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
                javascript: false,
            },
        });

        const finish = (result) => {
            if (settled) return;
            settled = true;
            resolve(result);
            if (!pdfWin.isDestroyed()) pdfWin.close();
            cleanupTempFile();
            const restoreFocus = () => {
                try {
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        mainWindow.blur();
                        mainWindow.focus();
                        mainWindow.webContents.focus();
                    }
                } catch { /* عدم امکان فوکوس نباید باعث خطای دیگری شود */ }
            };
            setImmediate(restoreFocus);
            setTimeout(restoreFocus, 200);
            setTimeout(restoreFocus, 600);
        };

        const safetyTimeout = setTimeout(() => finish({ success: false, error: 'زمان آماده‌سازی PDF به پایان رسید.' }), 20000);

        pdfWin.webContents.once('did-finish-load', () => {
            clearTimeout(safetyTimeout);
            // [برطرف شد] قبلاً اینجا pdfWin.showInactive() فراخوانی می‌شد.
            // برخلاف webContents.print() (که یک دیالوگ واقعی سیستم‌عامل
            // باز می‌کند و به یک پاس رندر/نمایش واقعی نیاز دارد)،
            // webContents.printToPDF() کاملاً داخلی و مستقل از نمایش
            // پنجره کار می‌کند — پنجره هرگز نیازی به show/showInactive
            // ندارد. حذف این فراخوانی هر ریسک باقی‌مانده‌ی تداخل با
            // فوکوس/فعال‌سازی پنجره اصلی در سطح سیستم‌عامل ویندوز را از
            // بین می‌برد؛ همان چیزی که گزارش شد بعد از خروجی PDF باعث
            // می‌شد کلیک چپ در فرم‌های ثبت تراکنش کار نکند.
            setTimeout(async () => {
                if (pdfWin.isDestroyed()) return;
                try {
                    const pdfBuffer = await pdfWin.webContents.printToPDF({
                        landscape: true,
                        printBackground: true,
                        pageSize: 'A4',
                        margins: { marginType: 'none' },
                    });

                    let desktopDir;
                    try {
                        desktopDir = app.getPath('desktop');
                    } catch {
                        desktopDir = app.getPath('documents');
                    }
                    const safeName = sanitizeFileNameForWindows(fileName);
                    const outputPath = path.join(desktopDir, `${safeName}.pdf`);
                    fs.writeFileSync(outputPath, pdfBuffer);
                    finish({ success: true, filePath: outputPath });
                } catch (err) {
                    finish({ success: false, error: String(err && err.message || err) });
                }
            }, 80);
        });

        pdfWin.webContents.once('did-fail-load', (_e, code, desc) => {
            clearTimeout(safetyTimeout);
            finish({ success: false, error: `بارگذاری محتوای PDF ناموفق بود: ${desc || code}` });
        });

        pdfWin.loadFile(tempFilePath);
    });
});

/**
 * پس از بسته شدن یک دیالوگ بومی alert()/confirm() در Renderer، این
 * کانال از Renderer فراخوانی می‌شود تا فوکوس واقعی پنجره (نه فقط DOM)
 * را با قطعیت به پنجره اصلی بازگرداند — رفع باگ شناخته‌شده‌ی ویندوز/
 * Electron که بعد از یک دیالوگ، فوکوس کیبورد/موس گم می‌شود.
 */
ipcMain.on('window:refocus', () => {
    try {
        if (mainWindow && !mainWindow.isDestroyed()) {
            app.focus({ steal: true });
            mainWindow.show();
            mainWindow.moveTop();
            mainWindow.focus();
            mainWindow.webContents.focus();
        }
    } catch { /* ignore */ }
});

// ===== چرخه حیات برنامه =====
app.whenReady().then(() => {
    // مقداردهی اولیه خودکار پایگاه داده پیش از ساخت پنجره (نیازمندی 3):
    // فایل دیتابیس/جداول در صورت نبود به‌صورت خودکار ساخته می‌شوند.
    db.initDatabase(app.getPath('userData'));

    // پاک‌سازی فایل‌های موقت چاپ (PrintTemp) که ممکن است از یک بسته
    // شدن ناگهانی/غیرعادی برنامه (کرش، Task Manager) باقی مانده باشند؛
    // این فایل‌ها صرفاً HTML موقت فیش/گزارش هستند و نگه‌داشتن آن‌ها
    // هیچ فایده‌ای ندارد.
    try {
        const printTempDir = path.join(app.getPath('userData'), 'PrintTemp');
        if (fs.existsSync(printTempDir)) {
            for (const name of fs.readdirSync(printTempDir)) {
                try { fs.unlinkSync(path.join(printTempDir, name)); } catch { /* ignore */ }
            }
        }
    } catch { /* عدم امکان پاک‌سازی نباید مانع راه‌اندازی برنامه شود */ }

    // اگر بررسی صحت اولیه (که initDatabase انجام داد) مشکلی پیدا کرده
    // باشد، پیش از ادامه به کاربر اطلاع می‌دهیم — بدون توقف اجباری
    // برنامه، چون ممکن است مشکل جزئی/غیربحرانی باشد و کاربر بخواهد
    // خودش از تنظیمات یک بازیابی دستی انجام دهد.
    try {
        const integrity = db.checkIntegrity();
        if (!integrity.ok) {
            dialog.showMessageBoxSync({
                type: 'warning',
                title: 'هشدار صحت پایگاه داده',
                message: 'بررسی اولیه صحت پایگاه داده مشکلاتی را نشان داد.',
                detail: `${integrity.issues.join('\n')}\n\nبرنامه باز می‌شود؛ توصیه می‌شود فوراً از بخش «تنظیمات» یک بازیابی از آخرین پشتیبان معتبر انجام دهید.`,
                buttons: ['متوجه شدم'],
            });
        }
    } catch { /* عدم امکان نمایش دیالوگ نباید مانع راه‌اندازی شود */ }

    createMainWindow();

    // پشتیبان‌گیری خودکار در شروع برنامه (Requirement: Backup on startup).
    // در پس‌زمینه اجرا می‌شود تا نمایش پنجره اصلی معطل نماند.
    withBackupLock(() => backupManager.performBackup(db.getDbHandle(), db.getPaths().backupsDir, db, 'startup_backup'))
        .then((result) => {
            if (!result.success) db.logAction('error', 'backup:startup:failed', result.error || '');
        })
        .catch((err) => db.logAction('error', 'backup:startup:unhandledError', String(err && err.message || err)));

    // پشتیبان‌گیری خودکار دوره‌ای هر ۳۰ دقیقه (Requirement: Backup every 30 minutes).
    // مستقیماً در main.js زمان‌بندی می‌شود (نه از طریق backupManager.scheduleAutoBackups)
    // تا بتواند از همان قفل withBackupLock استفاده کند و با بکاپ دستی/بازیابی همزمان تداخل نکند.
    autoBackupIntervalId = setInterval(() => {
        const handle = db.getDbHandle();
        const backupsDir = db.getPaths().backupsDir;
        if (!handle || !backupsDir) return;
        withBackupLock(() => backupManager.performBackup(handle, backupsDir, db, 'auto_backup'))
            .then((result) => {
                if (!result.success) db.logAction('error', 'backup:auto:failed', result.error || '');
            })
            .catch((err) => {
                try { db.logAction('error', 'backup:auto:unhandledError', String(err && err.message || err)); } catch { /* ignore */ }
            });
    }, backupManager.AUTO_BACKUP_INTERVAL_MS);

    app.on('activate', () => {
        // در macOS، با کلیک روی آیکن Dock، در صورت نبود پنجره‌ای، پنجره
        // جدید ساخته می‌شود (رفتار استاندارد اپلیکیشن‌های macOS)
        if (BrowserWindow.getAllWindows().length === 0) {
            createMainWindow();
        }
    });
});

/**
 * خروج امن (Requirement: Backup on shutdown):
 * پیش از خروج واقعی برنامه، یک پشتیبان نهایی گرفته می‌شود. چون این
 * عملیات async است و Electron به‌صورت پیش‌فرض منتظر Promise در
 * before-quit نمی‌ماند، رویداد یک‌بار preventDefault می‌شود، بکاپ/بستن
 * دیتابیس به‌صورت کامل اجرا می‌شود، و سپس app.quit() دوباره فراخوانی
 * می‌شود (این‌بار isQuittingGracefully=true است و اجازه خروج واقعی
 * داده می‌شود).
 */
app.on('before-quit', (event) => {
    if (isQuittingGracefully) return; // مرحله دوم: اجازه خروج واقعی

    event.preventDefault();

    if (autoBackupIntervalId) {
        clearInterval(autoBackupIntervalId);
        autoBackupIntervalId = null;
    }

    const dbHandle = db.getDbHandle();
    const backupsDir = db.getPaths().backupsDir;

    const finishQuit = () => {
        db.closeDatabase();
        isQuittingGracefully = true;
        app.quit();
    };

    if (!dbHandle || !backupsDir) {
        finishQuit();
        return;
    }

    // اگر یک بکاپ دستی/خودکار همزمان در حال اجراست، کمی صبر می‌کنیم تا
    // آزاد شود (حداکثر ۱۰ ثانیه) تا دو عملیات با هم روی همان اتصال تداخل نکنند
    waitForBackupLockFree()
        .then(() => withBackupLock(() => backupManager.performBackup(dbHandle, backupsDir, db, 'shutdown_backup')))
        .catch((err) => {
            try { db.logAction('error', 'backup:shutdown:failed', String(err && err.message || err)); } catch { /* ignore */ }
        })
        .finally(finishQuit);
});

app.on('window-all-closed', () => {
    // در macOS معمول است که برنامه تا فشردن صریح Cmd+Q باز بماند؛
    // در ویندوز/لینوکس با بسته شدن آخرین پنجره، برنامه بسته می‌شود.
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

// جلوگیری از اجرای همزمان چند نمونه از برنامه (Single Instance Lock)
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
        }
    });
}

// ----- سخت‌گیری‌های امنیتی سراسری (در سطح app، برای همه‌ی WebContents) -----

// جلوگیری از اتصال webview های ناخواسته (این برنامه از webview استفاده
// نمی‌کند، اما این کنترل به‌عنوان لایه دفاعی اضافه، طبق توصیه رسمی
// Electron اعمال می‌شود)
app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (event) => {
        event.preventDefault();
    });

    contents.on('will-navigate', (event, navigationUrl) => {
        const targetPath = safeFileUrlToPath(navigationUrl);
        const indexPath = path.join(APP_ROOT, 'index.html');
        if (targetPath !== indexPath) {
            event.preventDefault();
        }
    });
});
