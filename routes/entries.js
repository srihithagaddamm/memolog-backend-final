// routes/entries.js — Create, read, update, delete diary entries
const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth');
const Entry = require('../models/Entry');
const MoodHistory = require('../models/MoodHistory');
const User = require('../models/User');
const { upload } = require('../config/cloudinary');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const geminiApiKey = process.env.GEMINI_API_KEY;
let genAI = null;
if (geminiApiKey) {
  genAI = new GoogleGenerativeAI(geminiApiKey);
}

// All entry routes require login
router.use(protect);

// Helper: format date string YYYY-MM-DD
const toDateString = (date) => {
  const d = new Date(date);
  return d.toISOString().split('T')[0];
};

// Helper: update user streak
const updateStreak = async (userId, dateString) => {
  const user = await User.findById(userId);
  const today = toDateString(new Date());
  const yesterday = toDateString(new Date(Date.now() - 86400000));
  const last = user.lastWrittenDate ? toDateString(user.lastWrittenDate) : null;

  if (last === today) return; // Already written today
  if (last === yesterday) {
    user.currentStreak += 1;
  } else {
    user.currentStreak = 1; // Streak broken, reset
  }
  if (user.currentStreak > user.longestStreak) {
    user.longestStreak = user.currentStreak;
  }
  user.lastWrittenDate = new Date();
  user.totalEntries += 1;
  await user.save();
};

// ─────────────────────────────────────────
// POST /api/entries
// Create or update today's entry
// Body: { date, title, mood, blocks }
// ─────────────────────────────────────────
router.post('/', async (req, res) => {
  try {
    const { date, title, mood, blocks, mediaUrl, image, caption } = req.body;

    if (!mood || !blocks) {
      return res.status(400).json({ error: 'Mood and blocks are required.' });
    }

    const entryDate = new Date(date || Date.now());
    const dateString = toDateString(entryDate);

    // Find existing entry for today
    let entry = await Entry.findOne({ user: req.user._id, dateString });
    let isNewEntry = !entry;

    if (entry) {
      // SILVER BULLET: Completely overwrite the blocks array with the fresh frontend state
      entry.blocks = blocks;
      entry.title = title || entry.title;
      entry.mood = mood || entry.mood;
      entry.mediaUrl = mediaUrl || entry.mediaUrl;
      entry.image = image || entry.image;
      entry.caption = caption || entry.caption;
      
      // Save the clean state (triggers pre-save hook for word counts & photos status)
      await entry.save();
    } else {
      entry = await Entry.create({
        user: req.user._id,
        date: entryDate,
        dateString,
        title: title || '',
        mood,
        blocks,
        mediaUrl: mediaUrl || '',
        image: image || '',
        caption: caption || ''
      });
      await updateStreak(req.user._id, dateString);
    }

    // Save to mood history
    await MoodHistory.findOneAndUpdate(
      { user: req.user._id, dateString },
      { user: req.user._id, date: entryDate, dateString, month: dateString.slice(0, 7), mood, entry: entry._id },
      { upsert: true, new: true }
    );

    res.status(201).json({ message: 'Entry saved!', entry });

  } catch (err) {
    console.error('Create entry error:', err.message);
    res.status(500).json({ error: 'Could not save entry.' });
  }
});

// ─────────────────────────────────────────
// GET /api/entries
// Get all entries for the logged-in user
// Query params: ?page=1&limit=10&mood=happy
// ─────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    const { page = 1, limit = 10, mood, hasPhoto } = req.query;
    const filter = { user: req.user._id };

    if (mood) filter.mood = mood;
    if (hasPhoto === 'true') filter.hasPhotos = true;

    const entries = await Entry.find(filter)
      .sort({ date: -1 })
      .skip((page - 1) * limit)
      .limit(Number(limit))
      .select('-blocks.photos.publicId'); // Don't expose cloudinary IDs

    const total = await Entry.countDocuments(filter);

    res.json({
      entries,
      pagination: {
        total,
        page: Number(page),
        pages: Math.ceil(total / limit)
      }
    });

  } catch (err) {
    res.status(500).json({ error: 'Could not fetch entries.' });
  }
});

// ─────────────────────────────────────────
// GET /api/entries/today
// Get today's entry if it exists
// ─────────────────────────────────────────
router.get('/today', async (req, res) => {
  try {
    const dateString = toDateString(new Date());
    const entry = await Entry.findOne({ user: req.user._id, dateString });
    res.json({ entry: entry || null });
  } catch (err) {
    res.status(500).json({ error: 'Could not fetch today\'s entry.' });
  }
});

// ─────────────────────────────────────────
// GET /api/entries/:id
// Get a single entry by ID
// ─────────────────────────────────────────
router.get('/:id', async (req, res) => {
  try {
    const entry = await Entry.findOne({ _id: req.params.id, user: req.user._id });
    if (!entry) return res.status(404).json({ error: 'Entry not found.' });
    res.json({ entry });
  } catch (err) {
    res.status(500).json({ error: 'Could not fetch entry.' });
  }
});

// ─────────────────────────────────────────
// PATCH /api/entries/:id/release
// "Let it go" feature — marks entry as released / clears text
// ─────────────────────────────────────────
router.patch('/:id/release', async (req, res) => {
  try {
    const entry = await Entry.findOne({ _id: req.params.id, user: req.user._id });
    if (!entry) return res.status(404).json({ error: 'Entry not found.' });

    // Clear all text blocks but keep mood/date record
    entry.blocks.forEach(block => { block.text = ''; block.wordCount = 0; });
    entry.totalWordCount = 0;
    entry.isReleased = true;
    await entry.save();

    res.json({ message: 'Entry released. Let it go. 🕊', entry });
  } catch (err) {
    res.status(500).json({ error: 'Could not release entry.' });
  }
});

// ─────────────────────────────────────────
// DELETE /api/entries/:id
// Delete an entry permanently
// ─────────────────────────────────────────
router.delete('/:id', async (req, res) => {
  try {
    const entry = await Entry.findOneAndDelete({ _id: req.params.id, user: req.user._id });
    if (!entry) return res.status(404).json({ error: 'Entry not found.' });

    // Also remove from mood history
    await MoodHistory.deleteOne({ entry: req.params.id });

    res.json({ message: 'Entry deleted.' });
  } catch (err) {
    res.status(500).json({ error: 'Could not delete entry.' });
  }
});

// ── UPLOAD ENTRY WITH IMAGE & CAPTION ──
// POST /api/entries/upload
router.post('/upload', upload.single('image'), async (req, res) => {
  try {
    const { text, mood, caption } = req.body;
    const imageUrl = req.file ? req.file.path : null;

    const entryDate = new Date();
    const dateString = entryDate.toISOString().split('T')[0];

    const blocks = [
      {
        block: 'morning',
        text: text || '',
        wordCount: text ? text.split(/\s+/).filter(Boolean).length : 0,
        photos: imageUrl ? [{ url: imageUrl, caption: caption || '' }] : []
      }
    ];

    // Upsert logic to prevent duplicate key errors on the unique index {user, dateString}
    let entry = await Entry.findOne({ user: req.user._id, dateString });

    if (entry) {
      entry.text = text || '';
      entry.mood = mood || 'calm';
      if (imageUrl) {
        entry.image = imageUrl;
        entry.mediaUrl = imageUrl;
      }
      if (caption !== undefined) entry.caption = caption;
      entry.blocks = blocks;
      await entry.save();
    } else {
      entry = await Entry.create({
        user: req.user._id,
        date: entryDate,
        dateString: dateString,
        mood: mood || 'calm',
        text: text || '',
        image: imageUrl || '',
        mediaUrl: imageUrl || '',
        caption: caption || '',
        blocks: blocks
      });

      // Update user streak on new entry
      await updateStreak(req.user._id, dateString);
    }

    // Sync with MoodHistory for calendar heatmap tracking
    await MoodHistory.findOneAndUpdate(
      { user: req.user._id, dateString },
      { user: req.user._id, date: entryDate, dateString, month: dateString.slice(0, 7), mood: mood || 'calm', entry: entry._id },
      { upsert: true, new: true }
    );

    res.status(201).json(entry);

  } catch (error) {
    console.error(error);
    res.status(500).send("Server Error");
  }
});

// ─────────────────────────────────────────
// POST /api/entries/today/analyze
// Generate AI analysis for today's entry
// ─────────────────────────────────────────
router.post('/today/analyze', async (req, res) => {
  try {
    if (!genAI) {
      return res.status(400).json({ error: "Gemini API key is missing. Please configure GEMINI_API_KEY in your .env file." });
    }

    const dateString = req.body.dateString || toDateString(new Date());
    const entry = await Entry.findOne({ user: req.user._id, dateString });

    if (!entry) {
      return res.status(404).json({ error: "No entry found for today. Please write something first." });
    }

    const combinedText = entry.blocks.map(b => b.text || '').join(' ').trim();
    if (!combinedText || combinedText.length < 5) {
      return res.status(400).json({ error: "Please write a little more before generating an AI reflection." });
    }

    const model = genAI.getGenerativeModel({ model: "gemini-3.6-flash" });
    const prompt = `You are an empathetic journaling assistant. Read this diary entry and return a strict JSON object with no markdown formatting. It must contain: 'sentimentScore' (number between -1.0 for very sad to 1.0 for very happy), 'dominantEmotion' (1-2 words), 'reflection' (a short, compassionate 2-sentence reflection validating their feelings), and 'suggestions' (an array of 2 short, gentle actionable suggestions for their well-being). Diary Text: ${combinedText}`;

    const result = await model.generateContent(prompt);
    const response = await result.response;
    let responseText = response.text().trim();

    // Clean markdown code fence formatting if Gemini returns it
    if (responseText.startsWith('```json')) {
      responseText = responseText.replace(/^```json/, '').replace(/```$/, '').trim();
    } else if (responseText.startsWith('```')) {
      responseText = responseText.replace(/^```/, '').replace(/```$/, '').trim();
    }

    let parsedAnalysis;
    try {
      parsedAnalysis = JSON.parse(responseText);
    } catch (parseErr) {
      console.error("Failed to parse Gemini output as JSON:", responseText);
      return res.status(500).json({ error: "Failed to parse AI output. Please try again." });
    }

    // Set analyzedAt date
    parsedAnalysis.analyzedAt = new Date();

    // Update daily entry document
    entry.aiAnalysis = parsedAnalysis;
    await entry.save();

    res.json(entry);

  } catch (error) {
    console.error("AI Analysis Error:", error);
    res.status(500).json({ error: "Internal Server Error during AI Analysis: " + error.message });
  }
});

// GET /api/entries/weekly/analyze
// Generate AI reflection analysis for the last 7 days of entries
// ─────────────────────────────────────────
router.get('/weekly/analyze', async (req, res) => {
  try {
    if (!genAI) {
      return res.status(400).json({ error: "Gemini API key is missing. Please configure GEMINI_API_KEY in your .env file." });
    }

    const sevenDaysAgo = new Date(Date.now() - 7 * 86400000);
    const entries = await Entry.find({
      user: req.user._id,
      date: { $gte: sevenDaysAgo }
    }).sort({ date: 1 });

    let weeklyText = '';
    entries.forEach(entry => {
      if (entry.blocks && entry.blocks.length) {
        entry.blocks.forEach(b => {
          if (b.text) weeklyText += b.text + ' ';
        });
      }
    });
    weeklyText = weeklyText.trim();

    if (weeklyText.length < 20) {
      return res.status(400).json({ error: "Please write a bit more over the last week before requesting a weekly reflection." });
    }

    const model = genAI.getGenerativeModel({ model: "gemini-3.6-flash" });
    const prompt = `You are an empathetic, insightful journaling assistant. Analyze this combined text from the past week's diary entries and provide a "Weekly Sentiment Summary" (exactly 2-3 short, compassionate paragraphs). Focus on major emotional trends, core topics discussed, and close with a gentle, supportive piece of advice for the upcoming week. Diary context: ${weeklyText}`;

    const result = await model.generateContent(prompt);
    const response = await result.response;
    const responseText = response.text().trim();

    res.json({ analysis: responseText });
  } catch (err) {
    console.error('Weekly analysis error:', err.message);
    res.status(500).json({ error: 'Weekly reflection generation failed. Please try again.' });
  }
});

module.exports = router;
