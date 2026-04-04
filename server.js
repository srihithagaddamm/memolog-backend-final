// ─────────────────────────────────────────
// MEMOLOG — SERVER ENTRY POINT
// ─────────────────────────────────────────

const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
require('dotenv').config();

const app = express();

// ── MIDDLEWARE ──
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// CORS — allow your frontend to talk to backend
app.use(cors({
  origin: [
    'https://memolog-frontend-clean.onrender.com',
    'http://localhost:3000',
    'http://localhost:5000'
  ],
  credentials: true
}));

// General rate limit — 200 requests per 15 min
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  message: { error: 'Too many requests, please slow down.' }
});
app.use('/api/', limiter);

// Auth rate limit — 50 per 15 min (raised from 10 to fix 429 errors)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 50,
  message: { error: 'Too many login attempts, please wait 15 minutes.' }
});
app.use('/api/auth/', authLimiter);

// ── DATABASE CONNECTION ──
mongoose.connect(process.env.MONGODB_URI)
  .then(() => console.log('✅ MongoDB connected successfully'))
  .catch(err => {
    // Don't crash the server — let health check still respond
    console.error('❌ MongoDB connection failed:', err.message);
  });

// ── ROUTES ──
app.use('/api/auth',    require('./routes/auth'));
app.use('/api/entries', require('./routes/entries'));
app.use('/api/mood',    require('./routes/mood'));
app.use('/api/photos',  require('./routes/photos'));
app.use('/api/ai',      require('./routes/ai'));
app.use('/api/user',    require('./routes/user'));

// ── HEALTH CHECK ──
app.get('/', (req, res) => {
  res.json({
    status: 'MemoLog backend is running ✅',
    version: '1.0.0',
    db: mongoose.connection.readyState === 1 ? 'connected ✅' : 'disconnected ❌',
    time: new Date().toISOString()
  });
});

// ── GLOBAL ERROR HANDLER ──
app.use((err, req, res, next) => {
  console.error('Server error:', err.message);
  res.status(err.status || 500).json({
    error: err.message || 'Something went wrong on our end.'
  });
});

// ── START SERVER ──
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`🚀 MemoLog server running on port ${PORT}`);
});
