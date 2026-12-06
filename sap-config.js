// פרטי חיבור לסאפ Business One Service Layer
// קובץ נפרד כדי שיהיה קל לערוך בלי לגעת בלוגיקה של server.js
// חשוב: מומלץ בעתיד להחליף למשתמש ייעודי (API user) במקום משתמש אישי
//
// זהו קובץ הדגמה (clean-room) — שם השרת, מסד הנתונים והפרטים כולם בדויים.

module.exports = {
    SERVER: 'SRV-ERP01',
    PORT: 50000,
    COMPANY_DB: 'DEMOCO',
    // פרטי ההתחברות נטענים ממשתני סביבה בלבד (ראו .env.example), לעולם לא בקוד
    USERNAME: process.env.SAP_USERNAME || '',
    PASSWORD: process.env.SAP_PASSWORD || ''
};
