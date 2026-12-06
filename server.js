// ============================================================================
//  DemoLab - שרת אישור איסוף דיגיטלי  (clean-room sample)
//  עמדת פקיד (/station) · מסך חתימה בחלון השירות (/kiosk) · יומן (/log)
//  Node.js בלבד, בלי ספריות חיצוניות.
//
//  זהו שחזור נקי (clean-room) של ארכיטקטורת מערכת ייצור אמיתית שבניתי.
//  שמות שרתים, נתיבי רשת, שמות ספקים ונתוני לקוח כולם בדויים.
// ============================================================================

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const sapConfig = require('./sap-config');
const { generateConfirmationPdf } = require('./generate-pdf');

// ============================================================================
//  הגדרות. כל מה שצריך לשנות נמצא כאן.
// ============================================================================

const PORT = 3000;

// סיסמה לעמדה וליומן. נטען ממשתני סביבה (ראו .env.example); אם ריק, ההתחברות ליומן חסומה.
const LOG_PASSWORD = process.env.LOG_PASSWORD || '';
const LOG_SESSION_HOURS = 12;

// מפתח הטאבלט. אותו מפתח מופיע בכתובת ששמורה בטאבלט (קיצור הדרך למסך הבית)
// נטען ממשתני סביבה (ראו .env.example); אם ריק, ה-API של הטאבלט חסום.
const KIOSK_KEY = process.env.KIOSK_KEY || '';

// תיקייה משותפת שממנה סאפ קורא קבצים מצורפים (לשונית "קבצים מצורפים" במסמך)
const ATTACHMENTS_DIR = 'C:\\demo-server\\attachments';
// לצרף את אישור האיסוף גם ללשונית "קבצים מצורפים" בסאפ (בנוסף ל-Document One)
const ATTACH_TO_SAP = false;
const SKIP_SAP_LOOKUP = true;

// ---------- Document One (האטב הירוק) ----------
// Document One קולט קבצים מתיקייה, קורא את הברקוד ומתייק למסמך.
// כל עוד INTAKE_DIR הוא null, השרת לא שולח קבצים ל-Document One בכלל.
// אחרי שתיקיית הקליטה של המשתמש ב-Document One תועבר לתיקייה משותפת, לכתוב אותה כאן, למשל:
//   INTAKE_DIR: '\\\\SRV-FILES01\\SHARES\\קליטת ברקוד',
const DOCUMENT_ONE = {
    // השרת רץ היום על תחנת העבודה WH-PC1, לא על שרת הקבצים — נתיב מקומי (C:\...) לא נגיש משם.
    // חייבים נתיב רשת (UNC) לתיקייה המשותפת שצריך ליצור על שרת הקבצים. ראו README.md.
    INTAKE_DIR: process.env.DEMO_D1_INTAKE || '\\\\SRV-FILES01\\סריקות',
    ERROR_DIR: process.env.DEMO_D1_ERROR || null   // תיקיית השגיאות של Document One, אם ידועה
};

// ---------- ברקוד ----------
// פוענח מחשבונית לדוגמה שתויקה בפועל: Code 39 עם התוכן "SBO 8 OINV 500123".
// אותו מבנה משמש לתעודות משלוח (ODLN), כפי שרואים בשמות הקבצים בתיקיית DONE.
const BARCODE_PREFIX = 'SBO 8';

// ---------- סוגי מסמכים ----------
const DOC_TYPES = {
    OINV: { resource: 'Invoices', label: 'חשבונית מס' },
    ODLN: { resource: 'DeliveryNotes', label: 'תעודת משלוח' }
};

// ---------- עדכון שדות במסמך בסאפ אחרי החתימה ----------
// כבוי. לפני שמדליקים, לבדוק בסאפ את הערכים המותרים של U_Shipped
// (כלים > כלי התאמה אישית > שדות מוגדרי משתמש > שיווק > כותרת).
const UPDATE_SAP_FIELDS = false;
function sapFieldsForPickup(isoTimestamp) {
    const localDate = new Date(isoTimestamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Jerusalem' });
    return { U_Shipped: 'Y', U_Ship_date: localDate };
}

// הנוסח שהאוסף חותם עליו. מופיע במסך החתימה וב-PDF. מומלץ לאשר מול גורם משפטי.
const DECLARATION_TEXT = 'אני מאשר/ת שאספתי מ-DemoLab את הסחורה לפי המסמכים המפורטים.';

const MAX_DOCS_PER_PICKUP = 30;
const RETRY_EVERY_MINUTES = 5;         // ניסיון חוזר אוטומטי לסאפ ול-Document One
const RETRY_MAX_DAYS = 7;              // לא מנסים שוב רשומות ישנות יותר

const DELIVERIES_LOG_PATH = path.join(__dirname, 'deliveries.json');
const DRIVERS_PATH = path.join(__dirname, 'drivers.json');
const MAX_BODY_BYTES = 5 * 1024 * 1024;

// ============================================================================
//  עזרים
// ============================================================================

const isValidDocNum = (n) => /^\d{1,12}$/.test(String(n || '').trim());

function normalizePhone(phone) {
    let p = String(phone || '').replace(/\D/g, '');
    if (p.startsWith('972')) p = '0' + p.slice(3);
    return p;
}
const isValidPhone = (p) => /^0(5\d|[23489])\d{7}$/.test(p);

function escapeHtml(str) {
    return String(str == null ? '' : str).replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
}

function sanitizeForFilename(str) {
    return String(str || '').replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 40);
}

function formatDateTime(iso) {
    return new Date(iso).toLocaleString('he-IL', {
        timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
    });
}

const tableOf = (entry) => entry.docTable || 'OINV'; // רשומות ישנות הן תמיד חשבוניות
const docKey = (table, docNum) => `${table}:${docNum}`;

function readBody(req, res, onDone) {
    let body = '';
    let size = 0;
    let aborted = false;
    req.on('data', chunk => {
        if (aborted) return;
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
            aborted = true;
            sendJson(res, 413, { success: false, message: 'הבקשה גדולה מדי' });
            req.destroy();
            return;
        }
        body += chunk.toString();
    });
    req.on('end', () => {
        if (aborted) return;
        let parsed = {};
        try { parsed = body ? JSON.parse(body) : {}; } catch (e) {
            sendJson(res, 400, { success: false, message: 'בקשה לא תקינה' });
            return;
        }
        Promise.resolve(onDone(parsed)).catch(err => {
            console.error('Unhandled error:', err);
            if (!res.headersSent) sendJson(res, 500, { success: false, message: 'שגיאה פנימית בשרת' });
        });
    });
}

function safeEqual(a, b) {
    const bufA = Buffer.from(String(a || ''));
    const bufB = Buffer.from(String(b || ''));
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(req) {
    const out = {};
    (req.headers.cookie || '').split(';').forEach(part => {
        const idx = part.indexOf('=');
        if (idx > -1) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    });
    return out;
}

function sendJson(res, status, obj, extraHeaders) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(extraHeaders || {}) });
    res.end(JSON.stringify(obj));
}

const logSessions = new Map();

function createLogSession() {
    const id = crypto.randomBytes(24).toString('hex');
    logSessions.set(id, Date.now() + LOG_SESSION_HOURS * 60 * 60 * 1000);
    return id;
}

function isLoggedIn(req) {
    const sid = parseCookies(req).demo_log;
    if (!sid) return false;
    const expiresAt = logSessions.get(sid);
    if (!expiresAt) return false;
    if (Date.now() > expiresAt) { logSessions.delete(sid); return false; }
    return true;
}

function readJsonFile(filePath, fallback) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        const raw = fs.readFileSync(filePath, 'utf8');
        return raw.trim() ? JSON.parse(raw) : fallback;
    } catch (e) {
        console.error(`Error reading ${filePath}:`, e.message);
        return fallback;
    }
}

function writeJsonFile(filePath, data) {
    const tmp = filePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
}

// ============================================================================
//  יומן ושליחים קבועים
// ============================================================================

const readDeliveries = () => readJsonFile(DELIVERIES_LOG_PATH, []);
const writeDeliveries = (all) => writeJsonFile(DELIVERIES_LOG_PATH, all);

function appendDelivery(entry) {
    const all = readDeliveries();
    entry.id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    all.push(entry);
    writeDeliveries(all);
    return entry.id;
}

function updateDeliveryById(id, patch) {
    const all = readDeliveries();
    const idx = all.findIndex(d => d.id === id);
    if (idx === -1) return false;
    all[idx] = { ...all[idx], ...patch };
    writeDeliveries(all);
    return true;
}

function findLastDelivery(table, docNum) {
    return readDeliveries().reverse().find(d => tableOf(d) === table && String(d.docNum) === String(docNum)) || null;
}

const getDriver = (phone) => readJsonFile(DRIVERS_PATH, {})[phone] || null;

function saveDriver(phone, name, company) {
    const drivers = readJsonFile(DRIVERS_PATH, {});
    drivers[phone] = { name, company: company || '', lastUsed: new Date().toISOString() };
    writeJsonFile(DRIVERS_PATH, drivers);
}

// ============================================================================
//  ברקוד Code 39
// ============================================================================

const CODE39 = {
    '0': '000110100', '1': '100100001', '2': '001100001', '3': '101100000', '4': '000110001',
    '5': '100110000', '6': '001110000', '7': '000100101', '8': '100100100', '9': '001100100',
    'A': '100001001', 'B': '001001001', 'C': '101001000', 'D': '000011001', 'E': '100011000',
    'F': '001011000', 'G': '000001101', 'H': '100001100', 'I': '001001100', 'J': '000011100',
    'K': '100000011', 'L': '001000011', 'M': '101000010', 'N': '000010011', 'O': '100010010',
    'P': '001010010', 'Q': '000000111', 'R': '100000110', 'S': '001000110', 'T': '000010110',
    'U': '110000001', 'V': '011000001', 'W': '111000000', 'X': '010010001', 'Y': '110010000',
    'Z': '011010000', '-': '010000101', '.': '110000100', ' ': '011000100', '$': '010101000',
    '/': '010100010', '+': '010001010', '%': '000101010', '*': '010010100'
};

const barcodeText = (table, docNum) => `${BARCODE_PREFIX} ${table} ${docNum}`;

// SVG של Code 39 בלי ספרת ביקורת, כמו במקור. פס רחב = פי 3 מצר.
function code39Svg(text, { moduleMm = 0.33, heightMm = 14 } = {}) {
    const chars = `*${String(text).toUpperCase()}*`.split('');
    if (chars.some(c => !CODE39[c])) throw new Error(`Unsupported barcode character: ${text}`);
    const NARROW = 1, WIDE = 3, QUIET = 10;
    let x = QUIET;
    const rects = [];
    chars.forEach((c, ci) => {
        CODE39[c].split('').forEach((bit, i) => {
            const w = bit === '1' ? WIDE : NARROW;
            if (i % 2 === 0) rects.push(`<rect x="${x}" y="0" width="${w}" height="100"/>`);
            x += w;
        });
        if (ci < chars.length - 1) x += NARROW;
    });
    const totalUnits = x + QUIET;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${(totalUnits * moduleMm).toFixed(2)}mm" height="${heightMm}mm" ` +
        `viewBox="0 0 ${totalUnits} 100" preserveAspectRatio="none" shape-rendering="crispEdges"><g fill="#000">${rects.join('')}</g></svg>`;
}

// ============================================================================
//  PDF של אישור האיסוף
//  הוחלף מ-Chrome headless (execFileSync + --print-to-pdf) ל-pdf-lib טהור:
//  אין יותר תהליך דפדפן שרץ על תחנת העבודה, ולכן תוכנת EDR ארגונית לא חוסמת
//  את זה, והפונט העברי מוטבע ישירות בקובץ ה-PDF (ראו generate-pdf.js).
// ============================================================================

const PICKUP_TYPE_LABELS = { courier: 'שליח של חברת שליחויות', self: 'איסוף עצמי ע"י הלקוח' };

// ============================================================================
//  SAP Service Layer
// ============================================================================

let sapSession = { id: null, expiresAt: 0 };

function sapRequest(method, sapPath, body, sessionId) {
    return new Promise((resolve, reject) => {
        const payload = body ? JSON.stringify(body) : null;
        const headers = { 'Content-Type': 'application/json' };
        if (payload) headers['Content-Length'] = Buffer.byteLength(payload);
        if (sessionId) headers['Cookie'] = `B1SESSION=${sessionId}`;

        const req = https.request({
            hostname: sapConfig.SERVER, port: sapConfig.PORT, path: `/b1s/v1${sapPath}`,
            method, headers, rejectUnauthorized: false, timeout: 15000
        }, (res) => {
            let data = '';
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => {
                let parsed = null;
                try { parsed = data ? JSON.parse(data) : null; } catch (e) { /* לא JSON */ }
                resolve({ statusCode: res.statusCode, body: parsed, raw: data });
            });
        });
        req.on('timeout', () => { req.destroy(); reject(new Error('אין תשובה מסאפ')); });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

async function ensureSapSession() {
    if (sapSession.id && Date.now() < sapSession.expiresAt) return sapSession.id;
    const result = await sapRequest('POST', '/Login', {
        CompanyDB: sapConfig.COMPANY_DB, UserName: sapConfig.USERNAME, Password: sapConfig.PASSWORD
    });
    if (result.statusCode !== 200 || !result.body || !result.body.SessionId) {
        throw new Error(`ההתחברות לסאפ נכשלה (קוד ${result.statusCode})`);
    }
    sapSession.id = result.body.SessionId;
    sapSession.expiresAt = Date.now() + ((result.body.SessionTimeout || 30) - 2) * 60 * 1000;
    return sapSession.id;
}

async function sapCall(method, sapPath, body) {
    let sid = await ensureSapSession();
    let r = await sapRequest(method, sapPath, body, sid);
    if (r.statusCode === 401) {
        sapSession = { id: null, expiresAt: 0 };
        sid = await ensureSapSession();
        r = await sapRequest(method, sapPath, body, sid);
    }
    return r;
}

const BASE_FIELDS = 'DocEntry,DocNum,CardCode,CardName,DocDate,DocTotal,Cancelled,CancelStatus';
const udfsAvailable = {}; // לפי סוג מסמך: האם אפשר לקרוא את U_Shipped

async function lookupDoc(table, docNum) {
    const resource = DOC_TYPES[table].resource;
    const filter = encodeURIComponent(`DocNum eq ${docNum}`);
    let r = null;
    if (udfsAvailable[table] !== false) {
        r = await sapCall('GET', `/${resource}?$filter=${filter}&$select=${BASE_FIELDS},U_Shipped,U_Ship_date`);
        if (r.statusCode === 400) {
            udfsAvailable[table] = false;
            console.warn(`${table}: U_Shipped not readable, continuing without it`);
        }
    }
    if (udfsAvailable[table] === false) {
        r = await sapCall('GET', `/${resource}?$filter=${filter}&$select=${BASE_FIELDS}`);
    }
    if (r.statusCode !== 200 || !r.body || !Array.isArray(r.body.value)) {
        throw new Error(`שגיאה בפנייה לסאפ (קוד ${r.statusCode})`);
    }

    const rows = r.body.value.filter(d => d.CancelStatus !== 'csCancellation');
    if (rows.length === 0) return { found: false };
    if (rows.length > 1) return { found: true, ambiguous: true };
    const d = rows[0];
    return {
        found: true, table, docNum: String(d.DocNum), docEntry: d.DocEntry,
        customerName: d.CardName || '', total: d.DocTotal,
        cancelled: d.Cancelled === 'tYES' || d.CancelStatus === 'csYes',
        shipped: d.U_Shipped
    };
}

function isYesFlag(v) {
    if (v === undefined || v === null) return false;
    const s = String(v).trim();
    return s !== '' && !['N', 'n', '0', 'לא', 'tNO', 'No', 'no'].includes(s);
}

// table יכול להיות null (מספר שהוקלד ידנית). אז מחפשים בחשבוניות ובתעודות משלוח.
async function checkDocument(table, docNum) {
    if (SKIP_SAP_LOOKUP) { return { ok: true, table: table || 'OINV', typeLabel: DOC_TYPES[table || 'OINV'].label, docNum, docEntry: 0, customerName: 'TEST-BYPASS', total: 0, warning: null }; }
    let found;
    if (table) {
        found = await lookupDoc(table, docNum);
        if (!found.found) return { ok: false, table, docNum, error: `${DOC_TYPES[table].label} ${docNum} לא נמצאה בסאפ` };
    } else {
        const [inv, dln] = await Promise.all([lookupDoc('OINV', docNum), lookupDoc('ODLN', docNum)]);
        if (inv.found && dln.found) {
            return { ok: false, table: null, docNum, error: `קיימות גם חשבונית וגם תעודת משלוח מספר ${docNum}. סרקו את הברקוד שעל המסמך` };
        }
        found = inv.found ? inv : dln;
        if (!found.found) return { ok: false, table: null, docNum, error: `לא נמצא מסמך מספר ${docNum} בסאפ` };
        table = found.table;
    }
    const label = DOC_TYPES[table].label;
    if (found.ambiguous) return { ok: false, table, docNum, error: `יש בסאפ כמה מסמכים מסוג ${label} עם המספר ${docNum}` };
    if (found.cancelled) return { ok: false, table, docNum, error: `${label} ${docNum} מבוטלת` };

    let warning = null;
    const prev = findLastDelivery(table, docNum);
    if (prev) warning = `כבר נאספה ע"י ${prev.signerName || 'לא ידוע'}, ${formatDateTime(prev.timestamp)}`;
    else if (isYesFlag(found.shipped)) warning = 'מסומנת בסאפ כנאספה';

    return {
        ok: true, table, typeLabel: label, docNum: found.docNum, docEntry: found.docEntry,
        customerName: found.customerName, total: found.total, warning
    };
}

// מוסיף קובץ ללשונית "קבצים מצורפים" בלי לדרוס את הקיימים
async function attachFileToDoc(table, docEntry, fileName) {
    const resource = DOC_TYPES[table].resource;
    const newLine = {
        SourcePath: ATTACHMENTS_DIR,
        FileName: path.basename(fileName, path.extname(fileName)),
        FileExtension: path.extname(fileName).replace('.', '')
    };

    const docResult = await sapCall('GET', `/${resource}(${docEntry})?$select=DocEntry,AttachmentEntry`);
    if (docResult.statusCode !== 200) throw new Error(`קריאת המסמך מסאפ נכשלה (קוד ${docResult.statusCode})`);
    const existingEntry = docResult.body && docResult.body.AttachmentEntry;

    if (existingEntry) {
        const r = await sapCall('PATCH', `/Attachments2(${existingEntry})`, { Attachments2_Lines: [newLine] });
        if (r.statusCode !== 204 && r.statusCode !== 200) throw new Error(`הוספת הקובץ לצירופים נכשלה (קוד ${r.statusCode})`);
        return;
    }
    const createResult = await sapCall('POST', '/Attachments2', { Attachments2_Lines: [newLine] });
    if (createResult.statusCode !== 201 && createResult.statusCode !== 200) {
        throw new Error(`יצירת צירוף בסאפ נכשלה (קוד ${createResult.statusCode})`);
    }
    const b = createResult.body || {};
    const attachmentEntry = b.AbsoluteEntry !== undefined ? b.AbsoluteEntry : b.AttachmentEntry;
    if (attachmentEntry === undefined) throw new Error('סאפ לא החזירה מספר צירוף');
    const link = await sapCall('PATCH', `/${resource}(${docEntry})`, { AttachmentEntry: attachmentEntry });
    if (link.statusCode !== 204 && link.statusCode !== 200) throw new Error(`שיוך הקובץ למסמך נכשל (קוד ${link.statusCode})`);
}

// ============================================================================
//  סנכרון רשומה: סאפ + Document One
// ============================================================================

const inProgress = new Set();

async function syncToSap(entry) {
    const file = entry.pdfFileName || entry.fileName;
    if (!file) throw new Error('אין קובץ שמור לרשומה');
    const table = tableOf(entry);

    let docEntry = entry.docEntry;
    if (!docEntry) {
        const d = await lookupDoc(table, entry.docNum);
        if (!d.found) throw new Error(`${DOC_TYPES[table].label} ${entry.docNum} לא נמצאה בסאפ`);
        if (d.ambiguous) throw new Error(`יש בסאפ כמה מסמכים עם המספר ${entry.docNum}`);
        docEntry = d.docEntry;
    }

    if (ATTACH_TO_SAP) await attachFileToDoc(table, docEntry, file);

    let fieldsError = null;
    if (UPDATE_SAP_FIELDS) {
        const r = await sapCall('PATCH', `/${DOC_TYPES[table].resource}(${docEntry})`, sapFieldsForPickup(entry.timestamp));
        if (r.statusCode !== 204 && r.statusCode !== 200) fieldsError = `עדכון השדות במסמך נכשל (קוד ${r.statusCode})`;
    }
    return { docEntry, fieldsError };
}

// מעתיק את ה-PDF לתיקיית הקליטה של Document One. משם הוא מתייק לפי הברקוד.
function dropToDocumentOne(entry) {
    if (!DOCUMENT_ONE.INTAKE_DIR) throw new Error('תיקיית הקליטה של Document One לא הוגדרה');
    if (!entry.pdfFileName || !entry.hasBarcode) throw new Error('ל-PDF של הרשומה הזו אין ברקוד (נוצר בגרסה ישנה)');
    const src = path.join(ATTACHMENTS_DIR, entry.pdfFileName);
    if (!fs.existsSync(src)) throw new Error('קובץ ה-PDF לא נמצא בתיקיית הצירופים');
    const name = `${tableOf(entry)}${entry.docNum}_${Date.now()}.pdf`;
    fs.copyFileSync(src, path.join(DOCUMENT_ONE.INTAKE_DIR, name));
    return name;
}

// מצב התיוק ב-Document One: הקובץ עוד בתיקיית הקליטה = ממתין; נעלם משם = תויק
function documentOneStatus(entry) {
    if (!entry.d1File) return entry.d1Error ? 'error' : (DOCUMENT_ONE.INTAKE_DIR && entry.pdfFileName && entry.hasBarcode ? 'pending' : null);
    try {
        if (DOCUMENT_ONE.ERROR_DIR && fs.existsSync(path.join(DOCUMENT_ONE.ERROR_DIR, entry.d1File))) return 'rejected';
        if (DOCUMENT_ONE.INTAKE_DIR && fs.existsSync(path.join(DOCUMENT_ONE.INTAKE_DIR, entry.d1File))) return 'waiting';
        return 'filed';
    } catch (e) {
        return 'unknown';
    }
}

// מבצע את מה שעוד לא בוצע ברשומה: צירוף לסאפ ו/או שליחה ל-Document One
async function processDelivery(id, { forceD1 = false } = {}) {
    if (inProgress.has(id)) throw new Error('הרשומה כבר בטיפול');
    inProgress.add(id);
    const errors = [];
    try {
        const entry = readDeliveries().find(d => d.id === id);
        if (!entry) throw new Error('רשומה לא נמצאה');

        if (!entry.sapSynced) {
            try {
                const r = await syncToSap(entry);
                updateDeliveryById(id, { docEntry: r.docEntry, sapSynced: true, sapSyncedAt: new Date().toISOString(), sapError: null, sapFieldsError: r.fieldsError });
            } catch (e) {
                updateDeliveryById(id, { sapError: e.message });
                errors.push(e.message);
            }
        }

        const wantD1 = DOCUMENT_ONE.INTAKE_DIR && entry.pdfFileName && entry.hasBarcode && (forceD1 || !entry.d1File);
        if (wantD1) {
            try {
                const name = dropToDocumentOne(entry);
                updateDeliveryById(id, { d1File: name, d1SentAt: new Date().toISOString(), d1Error: null });
            } catch (e) {
                updateDeliveryById(id, { d1Error: e.message });
                errors.push(`Document One: ${e.message}`);
            }
        }
    } finally {
        inProgress.delete(id);
    }
    return errors;
}

// ניסיון חוזר אוטומטי לרשומות שנכשלו (למשל סאפ לא היה זמין)
async function retryFailed() {
    const cutoff = Date.now() - RETRY_MAX_DAYS * 24 * 60 * 60 * 1000;
    const todo = readDeliveries().filter(d =>
        d.pickupId && new Date(d.timestamp).getTime() > cutoff &&
        (!d.sapSynced || (DOCUMENT_ONE.INTAKE_DIR && d.pdfFileName && d.hasBarcode && !d.d1File)));
    for (const d of todo) {
        try { await processDelivery(d.id); } catch (e) { /* ננסה בפעם הבאה */ }
    }
    if (todo.length) console.log(`Auto-retry: ${todo.length} record(s) processed`);
}

async function finalizePickup(p, signatureDataUrl) {
    if (!fs.existsSync(ATTACHMENTS_DIR)) fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });
    const nowIso = new Date().toISOString();
    const stamp = Date.now();

    const sigFile = `Signature_Pickup_${stamp}_${p.id.slice(0, 6)}.png`;
    fs.writeFileSync(path.join(ATTACHMENTS_DIR, sigFile), signatureDataUrl.replace(/^data:image\/png;base64,/, ''), 'base64');

    const ids = [];
    for (const doc of p.docs) {
        let pdfFileName = null;
        try {
            const customerPart = sanitizeForFilename(doc.customerName);
            pdfFileName = `Pickup_${doc.table}_${doc.docNum}_${customerPart ? customerPart + '_' : ''}${stamp}.pdf`;
            await generateConfirmationPdf(
                { doc, pickup: p, timestamp: nowIso, signatureDataUrl },
                path.join(ATTACHMENTS_DIR, pdfFileName),
                { DOC_TYPES, PICKUP_TYPE_LABELS, DECLARATION_TEXT, CODE39, barcodeText, docKey, formatDateTime }
            );
        } catch (e) {
            console.error(`PDF failed for ${doc.table} ${doc.docNum}:`, e.message);
            pdfFileName = null;
        }
        ids.push(appendDelivery({
            docTable: doc.table, docNum: doc.docNum, docEntry: doc.docEntry, customerName: doc.customerName,
            pickupId: p.id, pickupType: p.pickupType, company: p.company,
            signerName: p.signerName, signerPhone: p.signerPhone,
            timestamp: nowIso, fileName: sigFile, pdfFileName, hasBarcode: !!pdfFileName,
            sapSynced: false, sapSyncedAt: null, sapError: null
        }));
    }
    console.log(`[Pickup signed] ${p.docs.map(d => d.table + ' ' + d.docNum).join(', ')}`);
    return ids;
}

async function processPickupInBackground(p, ids) {
    p.sync = { total: ids.length, done: 0, failed: 0, errors: [], d1: !!DOCUMENT_ONE.INTAKE_DIR };
    for (const id of ids) {
        try {
            const errs = await processDelivery(id);
            if (errs.length) { p.sync.failed++; p.sync.errors.push(...errs); } else p.sync.done++;
        } catch (e) {
            p.sync.failed++; p.sync.errors.push(e.message);
        }
    }
}

// ============================================================================
//  שרת HTTP
// ============================================================================

const PAGES = { '/log': 'log.html', '/tablet': 'tablet.html' };

function parseDocList(list) {
    // מקבל [{table, docNum}] או מחרוזות של מספרים
    const out = [];
    const seen = new Set();
    for (const item of Array.isArray(list) ? list : []) {
        const docNum = String(typeof item === 'object' && item ? item.docNum : item).trim();
        const t = typeof item === 'object' && item && item.table ? String(item.table).toUpperCase() : null;
        if (!isValidDocNum(docNum) || (t && !DOC_TYPES[t])) return null;
        const k = docKey(t || '?', docNum);
        if (!seen.has(k)) { seen.add(k); out.push({ table: t, docNum }); }
    }
    return out;
}

// בודק ומכין איסוף מנתוני טופס. מחזיר { pickup } או { status, message }.
async function preparePickup(data) {
    const signerName = String(data.signerName || '').trim().slice(0, 80);
    const signerPhone = normalizePhone(data.signerPhone);
    const pickupType = data.pickupType === 'self' ? 'self' : 'courier';
    const company = pickupType === 'courier' ? String(data.company || '').trim().slice(0, 60) : '';
    const list = parseDocList(data.docs || data.invoices);

    if (!signerName) return { status: 400, message: 'חסר שם האוסף' };
    if (!isValidPhone(signerPhone)) return { status: 400, message: 'מספר הטלפון לא תקין' };
    if (!list) return { status: 400, message: 'יש מספר מסמך לא תקין' };
    if (list.length === 0) return { status: 400, message: 'לא נבחרו מסמכים' };
    if (list.length > MAX_DOCS_PER_PICKUP) return { status: 400, message: `אפשר עד ${MAX_DOCS_PER_PICKUP} מסמכים באיסוף אחד` };

    // בודקים שוב מול סאפ, לא סומכים על הדפדפן
    let checked;
    try {
        checked = [];
        for (const d of list) checked.push(await checkDocument(d.table, d.docNum));
    } catch (e) {
        return { status: 502, message: `אין חיבור לסאפ: ${e.message}` };
    }
    const bad = checked.filter(c => !c.ok);
    if (bad.length) return { status: 400, message: bad.map(b => b.error).join('\n') };
    const keys = new Set();
    const docs = checked.filter(c => { const k = docKey(c.table, c.docNum); if (keys.has(k)) return false; keys.add(k); return true; });

    saveDriver(signerPhone, signerName, company);
    return {
        pickup: {
            id: crypto.randomBytes(12).toString('hex'), createdMs: Date.now(), status: 'waiting',
            signerName, signerPhone, company, pickupType,
            docs: docs.map(c => ({ table: c.table, docNum: c.docNum, docEntry: c.docEntry, customerName: c.customerName }))
        }
    };
}

const isPngDataUrl = (s) => typeof s === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(s);

const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const p = url.pathname;

    if (req.method === 'POST' && p === '/api/login') {
        readBody(req, res, (data) => {
            if (!LOG_PASSWORD || !safeEqual(data.password || '', LOG_PASSWORD)) {
                sendJson(res, 401, { success: false, message: 'סיסמה שגויה' });
                return;
            }
            const sid = createLogSession();
            sendJson(res, 200, { success: true }, {
                'Set-Cookie': `demo_log=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${LOG_SESSION_HOURS * 3600}`
            });
        });
        return;
    }

    if (req.method === 'POST' && p === '/api/logout') {
        const sid = parseCookies(req).demo_log;
        if (sid) logSessions.delete(sid);
        sendJson(res, 200, { success: true }, { 'Set-Cookie': 'demo_log=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
        return;
    }

    // ---------- הטאבלט (מוגן במפתח, בלי התחברות בסיסמה) ----------
    if (p.startsWith('/api/kiosk/')) {
        const key = url.searchParams.get('key') || req.headers['x-kiosk-key'] || '';
        if (!KIOSK_KEY || !safeEqual(key, KIOSK_KEY)) { sendJson(res, 403, { success: false, message: 'מפתח מסך שגוי' }); return; }

        // ---------- טאבלט: סריקה, פרטים וחתימה על אותו מכשיר ----------
        if (req.method === 'GET' && p === '/api/kiosk/lookup') {
            const docNum = String(url.searchParams.get('doc') || '').trim();
            const table = (url.searchParams.get('table') || '').toUpperCase() || null;
            if (!isValidDocNum(docNum) || (table && !DOC_TYPES[table])) {
                sendJson(res, 400, { success: false, message: 'מספר מסמך לא תקין' });
                return;
            }
            checkDocument(table, docNum)
                .then(doc => sendJson(res, 200, { success: true, doc }))
                .catch(e => sendJson(res, 502, { success: false, message: `אין חיבור לסאפ: ${e.message}` }));
            return;
        }

        if (req.method === 'GET' && p === '/api/kiosk/driver') {
            const phone = normalizePhone(url.searchParams.get('phone'));
            const d = isValidPhone(phone) ? getDriver(phone) : null;
            sendJson(res, 200, { success: true, driver: d ? { name: d.name, company: d.company } : null });
            return;
        }

        if (req.method === 'POST' && p === '/api/kiosk/submit') {
            readBody(req, res, async (data) => {
                if (!isPngDataUrl(data.signature)) {
                    sendJson(res, 400, { success: false, message: 'החתימה לא נקלטה. נסו לחתום שוב.' });
                    return;
                }
                const prep = await preparePickup(data);
                if (!prep.pickup) { sendJson(res, prep.status, { success: false, message: prep.message }); return; }
                const pk = prep.pickup;
                pk.status = 'saving';
                try {
                    const ids = await finalizePickup(pk, data.signature);
                    pk.status = 'done';
                    sendJson(res, 200, { success: true });
                    processPickupInBackground(pk, ids);
                } catch (e) {
                    console.error('Saving tablet pickup failed:', e);
                    sendJson(res, 500, { success: false, message: 'שמירת החתימה נכשלה. פנו לפקיד.' });
                }
            });
            return;
        }

        sendJson(res, 404, { success: false, message: 'לא נמצא' });
        return;
    }

    // ---------- שאר ה-API דורש התחברות (יומן בלבד) ----------
    if (p.startsWith('/api/')) {
        if (!isLoggedIn(req)) { sendJson(res, 401, { success: false, message: 'נדרשת התחברות' }); return; }

        // ---------- יומן ----------
        if (req.method === 'GET' && p === '/api/deliveries') {
            const list = readDeliveries().slice().reverse().map(d => ({
                ...d, docTable: tableOf(d), typeLabel: DOC_TYPES[tableOf(d)].label, d1Status: documentOneStatus(d)
            }));
            sendJson(res, 200, { success: true, deliveries: list, d1Enabled: !!DOCUMENT_ONE.INTAKE_DIR });
            return;
        }

        if (req.method === 'POST' && (p === '/api/sync-to-sap' || p === '/api/send-to-d1')) {
            readBody(req, res, async (data) => {
                try {
                    const errs = await processDelivery(data.id, { forceD1: p === '/api/send-to-d1' });
                    if (errs.length) sendJson(res, 500, { success: false, message: errs.join(' · ') });
                    else sendJson(res, 200, { success: true });
                } catch (e) {
                    sendJson(res, 500, { success: false, message: e.message });
                }
            });
            return;
        }

        if (req.method === 'GET' && (p === '/api/signature-image' || p === '/api/pdf-file')) {
            const safeName = path.basename(url.searchParams.get('file') || '');
            const isPdf = p === '/api/pdf-file';
            if (!safeName || path.extname(safeName).toLowerCase() !== (isPdf ? '.pdf' : '.png')) {
                res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('קובץ לא תקין');
                return;
            }
            fs.readFile(path.join(ATTACHMENTS_DIR, safeName), (err, content) => {
                if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('הקובץ לא נמצא'); return; }
                res.writeHead(200, { 'Content-Type': isPdf ? 'application/pdf' : 'image/png', 'Cache-Control': 'no-store' });
                res.end(content);
            });
            return;
        }

        sendJson(res, 404, { success: false, message: 'לא נמצא' });
        return;
    }

    // ---------- דפים ----------
    if (p === '/' || p === '/index.html') { res.writeHead(302, { Location: '/tablet' }); res.end(); return; }
    if (p === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    if (p === '/code39-reader.js') {
        fs.readFile(path.join(__dirname, 'code39-reader.js'), (err, content) => {
            if (err) { res.writeHead(404); res.end(); return; }
            res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(content);
        });
        return;
    }
    const page = PAGES[p.replace(/\/$/, '')];
    if (!page) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('הדף לא נמצא'); return; }
    fs.readFile(path.join(__dirname, page), (err, content) => {
        if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('הקובץ לא נמצא'); return; }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(content);
    });
});

server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
        console.error(`Port ${PORT} is already in use - the server is probably already running.`);
        process.exit(2); // start-server.bat מזהה את הקוד הזה ולא מנסה שוב
    }
    throw e;
});

server.listen(PORT, () => {
    console.log(`Demo server running: http://localhost:${PORT}/tablet`);
    console.log(`Log:                 http://localhost:${PORT}/log`);
    if (!fs.existsSync(path.join(__dirname, 'NotoSansHebrew.ttf'))) console.warn('WARNING: NotoSansHebrew.ttf not found next to server.js - PDFs will not be created');
    if (!LOG_PASSWORD) console.warn('WARNING: LOG_PASSWORD is not set - log/station login is disabled (see .env.example)');
    if (!KIOSK_KEY) console.warn('WARNING: KIOSK_KEY is not set - tablet API is disabled (see .env.example)');
    if (!sapConfig.USERNAME || !sapConfig.PASSWORD) console.warn('WARNING: SAP_USERNAME / SAP_PASSWORD are not set - SAP Service Layer login will fail (see .env.example)');
    console.log(DOCUMENT_ONE.INTAKE_DIR ? 'Document One intake: ON' : 'Document One intake: OFF (INTAKE_DIR not set)');
    setInterval(() => retryFailed().catch(e => console.error('Auto-retry error:', e.message)), RETRY_EVERY_MINUTES * 60 * 1000);
});
