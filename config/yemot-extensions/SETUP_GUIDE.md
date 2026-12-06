# מדריך הקמת שלוחות ימות המשיח
# מודיעין עילית אונליין

---

## צעד 1: היכנס לניהול המערכת
כנס לאתר ניהול ימות המשיח וגש לעץ השלוחות.

---

## צעד 2: העלה קובצי ext.ini

### שלוחה ראשית (/)
צור קובץ `ext.ini` עם תוכן:
```
type=menu
```
העלה לנתיב: `ivr2:/1/ext.ini`

---

### שלוחה 1 - חדשות אחרונות
צור קובץ `ext.ini`:
```
type=api
api_link=https://YOUR-SERVER.onrender.com/ivr/news
api_phone_send=yes
api_call_id_send=yes
```
העלה לנתיב: `ivr2:/1/1/ext.ini`

---

### שלוחה 4 - ארכיון
צור קובץ `ext.ini`:
```
type=api
api_link=https://YOUR-SERVER.onrender.com/ivr/archive
api_phone_send=yes
```
העלה לנתיב: `ivr2:/1/4/ext.ini`

---

### שלוחה 5 - קטגוריות
צור קובץ `ext.ini`:
```
type=api
api_link=https://YOUR-SERVER.onrender.com/ivr/ext/category
api_phone_send=yes
```
העלה לנתיב: `ivr2:/1/5/ext.ini`

---

### שלוחה 6 - שכונות
צור קובץ `ext.ini`:
```
type=api
api_link=https://YOUR-SERVER.onrender.com/ivr/ext/neighborhood
api_phone_send=yes
```
העלה לנתיב: `ivr2:/1/6/ext.ini`

---

### שלוחה 7 - עדכונים מאז האזנה אחרונה
צור קובץ `ext.ini`:
```
type=api
api_link=https://YOUR-SERVER.onrender.com/ivr/since-last
api_phone_send=yes
api_call_id_send=yes
```
העלה לנתיב: `ivr2:/1/7/ext.ini`

---

### שלוחה 8 - סיכום יומי
צור קובץ `ext.ini`:
```
type=api
api_link=https://YOUR-SERVER.onrender.com/ivr/ext/daily-summary
```
העלה לנתיב: `ivr2:/1/8/ext.ini`

---

### שלוחה 9 - מועדפים
צור קובץ `ext.ini`:
```
type=api
api_link=https://YOUR-SERVER.onrender.com/ivr/ext/favorites
api_phone_send=yes
```
העלה לנתיב: `ivr2:/1/9/ext.ini`

---

## צעד 3: יצירת קובצי שמע קבועים

יצור את קבצי השמע הבאים ועלה לנתיבים המתאימים:

| קובץ | נתיב | תוכן |
|------|------|-------|
| M1000.wav | ivr2:/1/M1000.wav | "שלום וברוך הבא למודיעין עילית אונליין" |
| no_news.wav | ivr2:/1/no_news.wav | "אין ידיעות כרגע. חזור מאוחר יותר." |
| no_archive.wav | ivr2:/1/no_archive.wav | "לא נמצאו ידיעות בתאריך זה." |
| no_favorites.wav | ivr2:/1/no_favorites.wav | "אין ידיעות מועדפות שמורות." |
| saved_favorite.wav | ivr2:/1/saved_favorite.wav | "הידיעה נשמרה במועדפים." |

---

## צעד 4: בדיקת תקינות

1. חייג לקו
2. לחץ 1 — ואמת שמושמעת ידיעה עם פתיח שעה
3. לחץ 7 — ואמת שמושמעים עדכונים חדשים
4. לחץ 0 — ואמת שחוזר לתפריט ראשי

---

## הערות חשובות

- **החלף `YOUR-SERVER`** בכתובת ה-Render האמיתית שלך
- ודא שהשרת נגיש ב-HTTPS (Render מספק זאת אוטומטית)
- אל תשכח להעלות קובצי M1000.wav לכל תפריט
- לאחר שינוי קבצי INI, בדוק שהשלוחה טוענת מחדש

---

## בדיקת API ידנית

בדוק שהשרת מגיב:
```
curl https://YOUR-SERVER.onrender.com/ivr/news?ApiPhone=0500000000
```

אמור לחזור תגובת IVR בפורמט:
```
read=ivr2:/1/news/xxx.wav,1,2,yes,no
tap=1,ivr2:/1/api/news?page=1
tap=0,ivr2:/1
```
