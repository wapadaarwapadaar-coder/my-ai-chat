import express from 'express';

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '100kb' }));
app.use(express.static('public'));

const API_KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.MODEL || 'claude-sonnet-5-5';
if (!API_KEY) {
  console.error('ANTHROPIC_API_KEY نشته.');
  process.exit(1);
}

// هر IP په یوه دقیقه کې 15 پیغامه
const hits = new Map();
function tooMany(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 60000);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > 15;
}

app.post('/api/chat', async (req, res) => {
  if (tooMany(req.ip)) return res.status(429).json({ error: 'ډېر پیغامونه. یو څه صبر وکړئ.' });

  const msgs = req.body?.messages;
  if (!Array.isArray(msgs) || !msgs.length) return res.status(400).json({ error: 'پیغام نشته.' });

  const clean = msgs.slice(-20).map(m => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: String(m.content || '').slice(0, 4000)
  }));
  while (clean.length && clean[0].role === 'assistant') clean.shift();
  if (!clean.length || clean[clean.length - 1].role !== 'user') {
    return res.status(400).json({ error: 'بد پیغام.' });
  }

  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 1000,
        system: 'ته یو ګټور AI مرستندوی یې. د کاروونکي په ژبه ځواب ورکړه.',
        messages: clean
      })
    });
    const data = await r.json();
    if (!r.ok) {
      console.error('API error:', data);
      return res.status(502).json({ error: 'د AI سرور ستونزه. وروسته بیا هڅه وکړئ.' });
    }
    const reply = data.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
    res.json({ reply });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'سرور ستونزه.' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('چالان شو: http://localhost:' + PORT));
