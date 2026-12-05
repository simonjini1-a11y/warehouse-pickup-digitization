// פרטי חיבור לסאפ Business One Service Layer
// קובץ נפרד כדי שיהיה קל לערוך בלי לגעת בלוגיקה של server.js
// חשוב: מומלץ בעתיד להחליף למשתמש ייעודי (API user) במקום משתמש אישי
//
// זהו קובץ הדגמה (clean-room) — שם השרת, מסד הנתונים והפרטים כולם בדויים.

module.exports = {
    SERVER: 'SRV-ERP01',
    PORT: 50000,
    COMPANY_DB: 'DEMOCO',
    USERNAME: '<REDACTED>',
    PASSWORD: '<REDACTED>' // להחליף בסיסמה האמיתית
};
