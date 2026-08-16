/**
 * =====================================================================
 * preload.js — Electron Preload Script
 * =====================================================================
 * این اسکریپت در یک context ایزوله (Isolated World) اجرا می‌شود؛ یعنی
 * صفحه (index.html / js/app.js) به هیچ ماژول Node.js یا Electron
 * دسترسی مستقیم ندارد. تنها API‌هایی که صراحتاً از طریق contextBridge
 * منتشر می‌شوند (زیر شیء window.electronAPI) در دسترس صفحه هستند.
 *
 * منطق برنامه اکنون به‌طور کامل بر پایه SQLite (از طریق database.js در
 * Main Process) است. localStorage به‌طور کامل حذف شده است. علاوه بر
 * چند API بی‌خطر اطلاعاتی (نسخه/پلتفرم)، این فایل namespace امن
 * window.electronAPI.db را نیز منتشر می‌کند که تنها راه ارتباط
 * js/app.js با پایگاه داده است.
 * =====================================================================
 */

'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * سطح API امن و محدود در دسترس Renderer.
 * فقط کانال‌های صراحتاً تعریف‌شده در main.js از این طریق قابل فراخوانی‌اند؛
 * ipcRenderer به‌طور مستقیم در اختیار صفحه قرار نمی‌گیرد.
 */
contextBridge.exposeInMainWorld('electronAPI', {
    /** دریافت نسخه برنامه (از package.json) */
    getVersion: () => ipcRenderer.invoke('app:getVersion'),

    /** دریافت اطلاعات پلتفرم/محیط اجرا (برای پشتیبانی/دیباگ) */
    getPlatformInfo: () => ipcRenderer.invoke('app:getPlatformInfo'),

    /**
     * خروج واقعی و کامل از برنامه (پس از ذخیره‌سازی توسط Renderer).
     * فراخوانی app.quit() در Main Process که به‌نوبه‌خود هندلر
     * before-quit را فعال می‌کند (بکاپ نهایی + بستن پنجره).
     */
    quitApp: () => ipcRenderer.invoke('app:quit'),

    /**
     * تولید PDF واقعی از یک سند HTML (بدون هیچ دیالوگ چاپی) و ذخیره
     * خودکار آن روی دسکتاپ کاربر با نام مشخص (برای خروجی‌های بیلانس
     * عمومی/متفرقه/عواید و مصارف/صورت‌حساب مشتری).
     */
    savePdfToDesktop: (html, fileName) => ipcRenderer.invoke('print:saveAsPDF', html, fileName),

    /**
     * چاپ یک سند HTML ایستا (فیش مینی‌پرینتر، بیلانس عمومی، گزارش‌های
     * PDF) از طریق دیالوگ واقعی چاپ ویندوز/سیستم‌عامل. کل HTML باید
     * از پیش (در Renderer) با تمام مقادیر جای‌گذاری‌شده ساخته شده باشد؛
     * این کانال هیچ جاوااسکریپتی را درون سند اجرا نمی‌کند.
     */
    printHtmlDocument: (html) => ipcRenderer.invoke('print:htmlDocument', html),

    /**
     * بازگرداندن اجباری فوکوس پنجره اصلی (رفع باگ ویندوز که بعد از
     * alert()/confirm() فوکوس گم می‌شود). یک‌طرفه (send) است، نیازی به
     * پاسخ ندارد.
     */
    refocusMainWindow: () => ipcRenderer.send('window:refocus'),

    /** پرچم کمکی برای تشخیص محیط اجرا در سمت Renderer در صورت نیاز */
    isElectron: true,

    /**
     * بررسی واقعی اتصال اینترنت (DNS lookup سریع در Main Process، نه
     * navigator.onLine که فقط اتصال به شبکه محلی را نشان می‌دهد و در
     * مواردی که کابل شبکه وصل ولی اینترنت قطع است، اشتباهاً true
     * برمی‌گرداند). پیش از بکاپ خودکار جیمیل هنگام خروج استفاده می‌شود.
     */
    checkInternet: () => ipcRenderer.invoke('net:checkOnline'),

    /**
     * ارسال واقعی یک پشتیبان JSON به جیمیل کاربر از طریق SMTP (با Gmail
     * App Password). jsonContent متن کامل JSON است (نه مسیر فایل)؛
     * nodemailer آن را مستقیماً به‌عنوان پیوست با نام fileName ارسال
     * می‌کند — نیازی به نوشتن فایل موقت روی دیسک نیست.
     */
    sendGmailBackup: (email, appPassword, jsonContent, fileName) =>
        ipcRenderer.invoke('gmail:sendBackup', email, appPassword, jsonContent, fileName),

    /**
     * لایه پایگاه داده (SQLite) — تنها راه ماندگاری داده در برنامه.
     * جایگزین کامل window.localStorage که در نسخه‌های قبلی استفاده
     * می‌شد؛ تمام عملیات از طریق IPC به Main Process (database.js)
     * فرستاده می‌شود.
     */
    db: {
        /** بارگذاری کامل وضعیت برنامه از SQLite */
        loadState: () => ipcRenderer.invoke('db:loadState'),
        /** ذخیره کامل وضعیت برنامه در SQLite (تراکنشی) */
        saveState: (state) => ipcRenderer.invoke('db:saveState', state),
        /**
         * نسخه همزمان (Sync) ذخیره‌سازی — فقط برای رویداد beforeunload
         * استفاده می‌شود، جایی که باید پیش از بسته شدن واقعی پنجره،
         * نوشتن SQLite حتماً و به‌صورت بلاک‌کننده کامل شده باشد.
         */
        saveStateSync: (state) => ipcRenderer.sendSync('db:saveStateSync', state),
        /** ثبت رخداد در جدول logs */
        log: (level, action, details) => ipcRenderer.invoke('db:log', level, action, details),
        /** دریافت آخرین رخدادهای ثبت‌شده */
        getRecentLogs: (limit) => ipcRenderer.invoke('db:getRecentLogs', limit),
        /** ثبت یک رکورد در تاریخچه پشتیبان‌گیری */
        addBackupHistory: (type, filePath, status, message) =>
            ipcRenderer.invoke('db:addBackupHistory', type, filePath, status, message),
        /** دریافت تاریخچه پشتیبان‌گیری */
        getBackupHistory: (limit) => ipcRenderer.invoke('db:getBackupHistory', limit),

        /** پشتیبان‌گیری دستی فوری از فایل SQLite زنده به Data/Backups/ */
        backupNow: () => ipcRenderer.invoke('db:backupNow'),
        /** لیست فایل‌های پشتیبان موجود (backup-YYYY-MM-DD-HH-MM.db) */
        listBackups: () => ipcRenderer.invoke('db:listBackups'),
        /** بازیابی کامل پایگاه داده از یک فایل پشتیبان مشخص (با اعتبارسنجی پیش از بازیابی) */
        restoreBackup: (filePath) => ipcRenderer.invoke('db:restoreBackup', filePath),
        /** بررسی صحت کامل پایگاه داده فعال (integrity_check/foreign_key_check/وجود جداول) */
        validateDatabase: () => ipcRenderer.invoke('db:validateDatabase'),
        /** دریافت مسیرهای فعلی Data/Backups */
        getDataPaths: () => ipcRenderer.invoke('db:getDataPaths'),
    },
});
