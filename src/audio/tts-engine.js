/**
 * מנוע TTS - יצירת קבצי שמע מטקסט
 * תומך ב-Gemini TTS ו-Google Cloud TTS
 */

const axios = require('axios');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logger = require('../logger');
const db = require('../db');
const momentTz = require('moment-timezone');
const { pcmToWav, isWav } = require('../automation/wav');

const AUDIO_DIR = process.env.AUDIO_STORAGE_PATH || './audio_files';
const INTRO_DIR = path.join(AUDIO_DIR, 'intros');
const NEWS_DIR = path.join(AUDIO_DIR, 'news');

// יצירת תיקיות
[AUDIO_DIR, INTRO_DIR, NEWS_DIR].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// --- Gemini TTS ---
// הערה: Gemini מחזיר PCM גולמי (audio/L16;rate=24000) בלי כותרת WAV. כאן עוטפים אותו כ-WAV תקין.
async function generateWithGemini(text, outputPath) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY לא מוגדר');
  const base = process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com';
  const model = process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts';

  const res = await axios.post(
    `${base}/v1beta/models/${model}:generateContent`,
    {
      contents: [{ parts: [{ text }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: process.env.GEMINI_TTS_VOICE || 'Algenib' }
          }
        }
      }
    },
    { timeout: 45000, headers: { 'x-goog-api-key': apiKey } }
  );

  const inline = res.data?.candidates?.[0]?.content?.parts?.find(p => p.inlineData)?.inlineData;
  if (!inline?.data) throw new Error('לא התקבל שמע מ-Gemini');

  let buffer = Buffer.from(inline.data, 'base64');
  if (!isWav(buffer)) {
    const rate = parseInt((/rate=(\d+)/.exec(inline.mimeType || '') || [])[1] || '24000', 10);
    buffer = pcmToWav(buffer, rate);
  }
  fs.writeFileSync(outputPath, buffer);
  return outputPath;
}

// --- Google Cloud TTS (גיבוי) ---
async function generateWithGoogleCloud(text, outputPath) {
  const apiKey = process.env.GOOGLE_TTS_API_KEY || process.env.GEMINI_API_KEY;
  
  const res = await axios.post(
    `https://texttospeech.googleapis.com/v1/text:synthesize?key=${apiKey}`,
    {
      input: { text },
      voice: {
        languageCode: 'he-IL',
        name: 'he-IL-Wavenet-A',
        ssmlGender: 'MALE'
      },
      audioConfig: {
        audioEncoding: 'LINEAR16',
        speakingRate: parseFloat(process.env.TTS_SPEED || '0.95'),
        pitch: -1.0
      }
    },
    { timeout: 30000 }
  );

  const audioContent = res.data?.audioContent;
  if (!audioContent) throw new Error('לא התקבל שמע מ-Google Cloud TTS');

  fs.writeFileSync(outputPath, Buffer.from(audioContent, 'base64'));
  return outputPath;
}

// --- יצירת שמע כללי ---
async function generateAudio(text, outputPath, options = {}) {
  const { provider = process.env.TTS_PROVIDER || 'gemini' } = options;

  logger.info(`יוצר שמע: ${text.substring(0, 60)}...`);

  try {
    if (provider === 'gemini') {
      return await generateWithGemini(text, outputPath);
    } else {
      return await generateWithGoogleCloud(text, outputPath);
    }
  } catch (err) {
    // ניסיון עם ספק חלופי
    logger.db.warn('audio', `ספק ${provider} נכשל, מנסה חלופה: ${err.message}`);
    if (provider === 'gemini') {
      return await generateWithGoogleCloud(text, outputPath);
    }
    throw err;
  }
}

// --- יצירת פתיח שעה ---
async function generateTimeAudio(introText, outputPath) {
  try {
    await generateAudio(introText, outputPath);
    logger.db.info('audio', `פתיח שעה נוצר: ${path.basename(outputPath)}`);
    return outputPath;
  } catch (err) {
    logger.db.error('audio', `שגיאה ביצירת פתיח שעה: ${err.message}`);
    return null;
  }
}

// --- יצירת שמע לידיעה ---
async function generateArticleAudio(article) {
  const shortId = article.id.replace(/-/g, '').substring(0, 12);
  const outputPath = path.join(NEWS_DIR, `${shortId}.wav`);

  // אם כבר קיים
  if (fs.existsSync(outputPath)) {
    return outputPath;
  }

  // הכנת טקסט להקראה
  const ttsText = buildTTSText(article);

  try {
    await generateAudio(ttsText, outputPath);

    // שמירה בבסיס נתונים
    await db.query(
      `UPDATE articles SET audio_file_path = $1, audio_created_at = NOW() WHERE id = $2`,
      [outputPath, article.id]
    );

    logger.db.info('audio', `שמע נוצר לידיעה: ${article.title.substring(0, 50)}`);
    return outputPath;
  } catch (err) {
    logger.db.error('audio', `שגיאה ביצירת שמע לידיעה: ${err.message}`, { articleId: article.id });
    return null;
  }
}

// --- בניית טקסט להקראה ---
function buildTTSText(article) {
  const parts = [];

  // כותרת
  parts.push(article.title);

  // תקציר מותאם TTS (עדיף) או תוכן מקוצר
  if (article.summary_for_tts) {
    parts.push(article.summary_for_tts);
  } else if (article.summary) {
    parts.push(article.summary);
  } else if (article.content) {
    // קיצור לידיעה טלפונית
    const shortened = article.content
      .replace(/<[^>]+>/g, '') // הסרת HTML
      .replace(/\s+/g, ' ')
      .trim()
      .substring(0, 600);
    parts.push(shortened);
  }

  // מקור
  if (article.source_name) {
    parts.push(`מקור: ${article.source_name}.`);
  }

  return parts.join('. ');
}

// --- יצירת תקציר AI ---
async function generateAISummary(article) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  const prompt = `צור תקציר קצר וטבעי לידיעה הבאה, המתאים להקראה טלפונית בעברית. 
  הגבל ל-3 משפטים. כתוב בשפה פשוטה וברורה. אל תכלול מקורות מידע חיצוניים.
  
  כותרת: ${article.title}
  תוכן: ${(article.content || '').substring(0, 1000)}`;

  try {
    const res = await axios.post(
      `${process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com'}/v1beta/models/${process.env.GEMINI_TEXT_MODEL || 'gemini-2.5-flash'}:generateContent`,
      {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: 200, temperature: 0.3 }
      },
      { timeout: 20000, headers: { 'x-goog-api-key': apiKey } }
    );

    const summary = res.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (summary) {
      await db.query(
        'UPDATE articles SET summary_for_tts = $1 WHERE id = $2',
        [summary, article.id]
      );
    }
    return summary;
  } catch (err) {
    logger.db.warn('audio', `שגיאת AI summary: ${err.message}`);
    return null;
  }
}

// --- תור עיבוד שמע ---
class AudioQueue {
  constructor() {
    this.queue = [];
    this.processing = false;
    this.processed = 0;
    this.failed = 0;
  }

  add(article) {
    if (!this.queue.find(a => a.id === article.id)) {
      this.queue.push(article);
      this.process();
    }
  }

  async process() {
    if (this.processing || this.queue.length === 0) return;
    this.processing = true;

    while (this.queue.length > 0) {
      const article = this.queue.shift();
      try {
        // קודם תקציר AI
        if (!article.summary_for_tts) {
          await generateAISummary(article);
        }
        // אחר כך שמע
        await generateArticleAudio(article);
        this.processed++;
      } catch (err) {
        this.failed++;
        logger.db.warn('audio', `תור: שגיאה בעיבוד ידיעה: ${err.message}`);
      }

      // השהייה בין ידיעות
      await new Promise(r => setTimeout(r, 2000));
    }

    this.processing = false;
  }

  getStatus() {
    return {
      queued: this.queue.length,
      processing: this.processing,
      processed: this.processed,
      failed: this.failed,
    };
  }
}

const audioQueue = new AudioQueue();

module.exports = {
  generateAudio,
  generateTimeAudio,
  generateArticleAudio,
  generateAISummary,
  buildTTSText,
  audioQueue,
};
