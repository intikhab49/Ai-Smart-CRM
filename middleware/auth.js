require('dotenv').config();

const PUBLIC_PATHS = ['/api/webhooks', '/api/auth', '/api/health'];

function authMiddleware(req, res, next) {
  if (PUBLIC_PATHS.some(p => req.path.startsWith(p))) {
    return next();
  }

  const apiKey = req.headers['x-api-key'] || req.query.api_key;

  if (!apiKey || apiKey !== process.env.CRM_API_KEY) {
    return res.status(401).json({ error: 'Unauthorized. Provide x-api-key header.' });
  }

  next();
}

module.exports = { authMiddleware };
