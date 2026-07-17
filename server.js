require('dotenv').config();
const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
const path = require('path');

const { testConnection, ensureIndexes } = require('./config/db');
const { authMiddleware } = require('./middleware/auth');

const dashboardRoutes = require('./routes/dashboard');
const leadsRoutes = require('./routes/leads');
const callsRoutes = require('./routes/calls');
const contactsRoutes = require('./routes/contacts');
const campaignsRoutes = require('./routes/campaigns');
const agentsRoutes = require('./routes/agents');
const analyticsRoutes = require('./routes/analytics');
const webhooksRoutes = require('./routes/webhooks');
const authRoutes = require('./routes/auth');
const segmentsRoutes = require('./routes/segments');
const dialerRoutes = require('./routes/dialer');
const stripeWebhookRoutes = require('./routes/stripe-webhook');
const paymentsRoutes = require('./routes/payments');
const providersRoutes = require('./routes/providers');

const app = express();
app.set('trust proxy', 1); // Trust Caddy reverse proxy — required for HTTPS detection behind proxy
const PORT = process.env.PORT || 3456;

// #13: Last-resort crash handlers. Without these, a single unhandled promise
// rejection or thrown error anywhere kills the whole CRM mid-call. We log
// loudly and keep running. (pm2 is still the real safety net if the process
// ever does die — these just stop it from dying over recoverable errors.)
process.on('unhandledRejection', (reason) => {
  console.error('[UNHANDLED REJECTION]', reason && reason.stack ? reason.stack : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION]', err && err.stack ? err.stack : err);
});

app.use(cors({
  origin: function(origin, callback) {
    if (!origin) return callback(null, true);
    if (origin.includes('localhost') || origin.includes('127.0.0.1')) return callback(null, true);
    if (origin.includes('example.com')) return callback(null, true);
    callback(new Error('Origin not allowed by CORS'));
  }
}));
// LOW-6: Custom morgan format that redacts query strings (hides webhook tokens)
morgan.token('safe-url', (req) => {
  const url = req.originalUrl || req.url;
  // Strip query string from webhook URLs to avoid logging tokens
  if (url.includes('/api/webhooks/')) return url.split('?')[0];
  return url;
});
app.use(morgan(':method :safe-url :status :res[content-length] - :response-time ms'));
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

// Simple rate limiter
const rateLimit = {};
function rateLimiter(maxRequests = 100, windowMs = 60000) {
  return (req, res, next) => {
    const key = req.ip || req.connection.remoteAddress;
    const now = Date.now();
    if (!rateLimit[key]) rateLimit[key] = [];
    rateLimit[key] = rateLimit[key].filter(t => t > now - windowMs);
    if (rateLimit[key].length >= maxRequests) {
      return res.status(429).json({ error: 'Too many requests' });
    }
    rateLimit[key].push(now);
    next();
  };
}

app.use('/api/auth/login', rateLimiter(10, 60000));
app.use(rateLimiter(200, 60000));

// CSP headers for Brave/Chrome
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' https:; script-src 'self' 'unsafe-inline' https:; style-src 'self' 'unsafe-inline' https:; font-src 'self' https:; img-src 'self' data: https:;");
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

app.use('/api/auth', authRoutes);
app.use('/api/dashboard', authMiddleware, dashboardRoutes);
app.use('/api/leads', authMiddleware, leadsRoutes);
app.use('/api/calls', authMiddleware, callsRoutes);
app.use('/api/contacts', authMiddleware, contactsRoutes);
app.use('/api/campaigns', authMiddleware, campaignsRoutes);
app.use('/api/agents', authMiddleware, agentsRoutes);
app.use('/api/analytics', authMiddleware, analyticsRoutes);
app.use('/api/segments', authMiddleware, segmentsRoutes);
app.use('/api/dialer', authMiddleware, dialerRoutes);
app.use('/api/payments', authMiddleware, paymentsRoutes);
app.use('/api/providers', authMiddleware, providersRoutes);

app.use('/api/webhooks', webhooksRoutes);
app.use('/api/webhooks', stripeWebhookRoutes);

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

async function start() {
  try {
    const dbOk = await testConnection();
    if (!dbOk) {
      console.warn('WARNING: Database not available. Please configure DB and run: npm run setup-db');
      console.warn('The server will start but endpoints will return errors.\n');
    } else {
      console.log('Database connected.');
      await ensureIndexes();
      // 4.5: Call recoverSessions AFTER DB is ready (moved from dialer.js module load)
      try {
        const dialer = require('./routes/dialer');
        await dialer.recoverSessions();
      } catch (e) {
        console.warn('Dialer recovery skipped:', e.message);
      }
    }
  } catch (err) {
    console.warn('WARNING: Database connection failed:', err.message);
    console.warn('The server will start but endpoints will return errors.\n');
  }

  const server = app.listen(PORT, () => {
    console.log(`eRideUp CRM API running on http://localhost:${PORT}`);
    console.log(`Dashboard: http://localhost:${PORT}`);

    // Payment check cron — every 5 minutes
    const { runPaymentCheck } = require('./services/payment-check');
    let paymentCronRunning = false; // #12: prevent overlapping runs
    setInterval(async () => {
      if (paymentCronRunning) { console.warn('[PAYMENT CRON] Previous run still going — skipping tick'); return; }
      paymentCronRunning = true;
      try {
        const result = await runPaymentCheck();
        if (result.converted > 0) {
          console.log(`[PAYMENT CRON] Checked ${result.checked}, converted ${result.converted}`);
        }
      } catch (e) {
        console.error('[PAYMENT CRON] Error:', e.message);
      } finally {
        paymentCronRunning = false;
      }
    }, 5 * 60 * 1000);
    console.log('Payment check cron started (every 5 min)');

    // Auto-redial scheduler — checks for due contacts in active campaigns with auto_redial_enabled=1
    const { runAutoRedial, INTERVAL_MS } = require('./services/auto-redial');
    let autoRedialRunning = false; // #12: prevent overlapping runs
    setInterval(async () => {
      if (autoRedialRunning) { console.warn('[AUTO-REDIAL] Previous run still going — skipping tick'); return; }
      autoRedialRunning = true;
      try {
        await runAutoRedial();
      } catch (e) {
        console.error('[AUTO-REDIAL] Error:', e.message);
      } finally {
        autoRedialRunning = false;
      }
    }, INTERVAL_MS);
    console.log(`Auto-redial scheduler started (every ${INTERVAL_MS / 1000}s)`);

    // Periodic backfill — catches anything webhooks miss (transcripts, Twilio SIDs, outcomes, statuses)
    const { startBackfill } = require('./services/backfill');
    startBackfill();
  }).on('error', (err) => {
    console.error('Server failed to start:', err.message);
    process.exit(1);
  });

  // #14: Graceful shutdown. On pm2 restart or Ctrl-C, stop taking new
  // connections and let in-flight requests (a live webhook, a dialer tick)
  // finish before exiting, instead of dropping them mid-write.
  function shutdown(signal) {
    console.log(`[SHUTDOWN] ${signal} received — closing server gracefully...`);
    server.close(() => {
      console.log('[SHUTDOWN] HTTP server closed. Exiting.');
      process.exit(0);
    });
    // Force-exit if close hangs on a stuck socket.
    setTimeout(() => {
      console.error('[SHUTDOWN] Forced exit after 10s timeout.');
      process.exit(1);
    }, 10000).unref();
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

start();
