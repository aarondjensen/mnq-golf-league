// Echoes a client-built .ics back as a download (iOS Safari will not save a
// Blob URL, so the round trip is the workaround). Kept deliberately narrow:
// it is unauthenticated, so it only ever serves something that looks like an
// iCalendar body, and the filename is reduced to safe characters before it
// reaches a response header.
const MAX_ICS_BYTES = 256 * 1024;

export default function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { ics, filename } = req.body || {};
    if (!ics || typeof ics !== 'string') return res.status(400).json({ error: 'Missing ics data' });
    if (ics.length > MAX_ICS_BYTES) return res.status(413).json({ error: 'Calendar file too large' });
    if (!ics.trimStart().startsWith('BEGIN:VCALENDAR')) return res.status(400).json({ error: 'Not a calendar file' });

    const base = String(filename || 'schedule.ics').replace(/[^A-Za-z0-9._ -]/g, '').slice(0, 80) || 'schedule.ics';
    const safe = /\.ics$/i.test(base) ? base : `${base}.ics`;

    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safe}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.status(200).send(ics);
  } catch {
    res.status(500).json({ error: 'Failed to generate calendar file' });
  }
}
