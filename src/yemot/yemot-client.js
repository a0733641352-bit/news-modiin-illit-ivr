/**
 * ימות המשיח - מודול אינטגרציה
 * מבוסס על Skill התיעוד הרשמי
 */

const axios = require('axios');
const FormData = require('form-data');
const fs = require('fs');
const path = require('path');
const logger = require('../logger');

const YEMOT_BASE = process.env.YEMOT_BASE_URL || 'https://www.call2all.co.il/ym/api';

class YemotClient {
  constructor() {
    this.token = process.env.YEMOT_TOKEN;
    this.systemId = process.env.YEMOT_SYSTEM_ID;
    this.sessionToken = null;
  }

  // --- אימות ---
  async getSession() {
    try {
      const res = await axios.post(`${YEMOT_BASE}/Login`, {
        token: this.token,
      }, { timeout: 15000 });

      if (res.data?.responseStatus === 'OK') {
        this.sessionToken = res.data.token || this.token;
        return true;
      }
      logger.warn('yemot', 'כניסה נכשלה', { status: res.data?.responseStatus });
      return false;
    } catch (err) {
      logger.error('yemot', `שגיאת חיבור: ${err.message}`);
      return false;
    }
  }

  async command(name, params = {}) {
    const res = await axios.post(`${YEMOT_BASE}/${name}`, {
      token: this.sessionToken || this.token,
      ...params,
    }, { timeout: 20000 });

    if (!['OK', 'ok'].includes(res.data?.responseStatus)) {
      throw new Error(`Yemot ${name} failed: ${res.data?.responseStatus} - ${JSON.stringify(res.data)}`);
    }
    return res.data;
  }

  // --- העלאת קובץ שמע ---
  async uploadAudioFile(localPath, remotePath) {
    try {
      const form = new FormData();
      form.append('token', this.sessionToken || this.token);
      form.append('path', remotePath);
      form.append('file', fs.createReadStream(localPath));

      const res = await axios.post(`${YEMOT_BASE}/UploadFile`, form, {
        headers: form.getHeaders(),
        timeout: 60000,
        maxContentLength: 50 * 1024 * 1024,
      });

      if (res.data?.responseStatus === 'OK') {
        logger.db.info('yemot', `קובץ הועלה: ${remotePath}`);
        return true;
      }
      logger.error('yemot', `העלאה נכשלה: ${remotePath}`, { status: res.data?.responseStatus });
      return false;
    } catch (err) {
      logger.error('yemot', `שגיאת העלאה: ${err.message}`);
      return false;
    }
  }

  // --- קריאת תיקייה ---
  async getDir(remotePath) {
    try {
      const res = await this.command('GetIVR2Dir', { path: remotePath });
      return res.files || [];
    } catch (err) {
      logger.error('yemot', `שגיאת קריאת תיקייה: ${err.message}`);
      return [];
    }
  }

  // --- עדכון שלוחה ---
  async updateExtension(extPath, iniContent) {
    try {
      // העלאה כקובץ טקסט
      const tmpPath = `/tmp/ext_${Date.now()}.ini`;
      fs.writeFileSync(tmpPath, iniContent, 'utf8');
      
      await this.uploadAudioFile(tmpPath, `ivr2:/${extPath}/ext.ini`);
      fs.unlinkSync(tmpPath);
      return true;
    } catch (err) {
      logger.error('yemot', `שגיאת עדכון שלוחה: ${err.message}`);
      return false;
    }
  }

  // --- בדיקת תקינות ---
  async healthCheck() {
    try {
      const ok = await this.getSession();
      return { status: ok ? 'ok' : 'error', connected: ok };
    } catch (err) {
      return { status: 'error', error: err.message };
    }
  }

  // --- קבלת שיחות פעילות ---
  async getActiveCalls() {
    try {
      const res = await this.command('GetIncomingCalls');
      return res.calls || [];
    } catch { return []; }
  }
}

// ============================================================
// IVR API Handler - מטפל בבקשות מימות המשיח
// ============================================================

/**
 * פורמט תשובה לימות המשיח
 * action: 'read' - השמעת קובץ
 * action: 'go_to_folder' - מעבר לשלוחה
 * action: 'routing' - ניתוב
 */
function yemotResponse(action, ...params) {
  return `${action}=${params.join(',')}`;
}

function readFile(filePath, ...moreFiles) {
  const paths = [filePath, ...moreFiles].filter(Boolean);
  return `read=${paths.join(',')},1,2,yes,no`;
}

function goToFolder(folderPath) {
  return `go_to_folder=${folderPath}`;
}

function hangup() {
  return 'go_to_folder=hangup';
}

// תשובת JSON עם פעולות מרובות
function buildResponse(actions) {
  return actions.join('\n');
}

// ============================================================
// מנהל קבצי IVR - פרסום ידיעות לימות המשיח
// ============================================================

class YemotPublisher {
  constructor(client) {
    this.client = client;
    this.basePath = 'ivr2:/1';
  }

  // פרסום ידיעה חדשה
  async publishArticle(article, audioPath) {
    if (!audioPath || !fs.existsSync(audioPath)) {
      logger.warn('yemot', `קובץ שמע לא נמצא: ${audioPath}`);
      return false;
    }

    // שם קובץ לפי מזהה ידיעה
    const shortId = article.id.replace(/-/g, '').substring(0, 12);
    const remotePath = `${this.basePath}/news/${shortId}.wav`;

    const success = await this.client.uploadAudioFile(audioPath, remotePath);
    if (success) {
      // עדכון נתיב בבסיס הנתונים
      await require('../db').query(
        'UPDATE articles SET audio_file_path = $1, audio_created_at = NOW() WHERE id = $2',
        [remotePath, article.id]
      );
    }
    return success;
  }

  // עדכון רשימת ידיעות אחרונות (קובץ טקסט עם מסלולי קבצים)
  async updateNewsList(articles) {
    const lines = articles.map(a => {
      const shortId = a.id.replace(/-/g, '').substring(0, 12);
      return `${this.basePath}/news/${shortId}.wav`;
    });

    const content = lines.join('\n');
    const tmpPath = `/tmp/news_list_${Date.now()}.txt`;
    fs.writeFileSync(tmpPath, content, 'utf8');

    await this.client.uploadAudioFile(tmpPath, `${this.basePath}/news_list.txt`);
    fs.unlinkSync(tmpPath);
  }
}

const yemotClient = new YemotClient();

module.exports = {
  yemotClient,
  YemotPublisher,
  readFile,
  goToFolder,
  hangup,
  buildResponse,
  yemotResponse,
};
